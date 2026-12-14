import type {Executor,Row} from './db';
import type {FlowInboundSignal,SocialChannelConfig} from './social-channels';

export type ServiceDeps = {
  db: Executor;
  tx: typeof import('./db').transaction;
  hash: (value:string)=>string;
  uuid: ()=>string;
  timestamp: (ms:number)=>string;
  fingerprint: typeof import('./social-channels').socialConfigFingerprint;
  ready: typeof import('./social-channels').socialVerificationReady;
  verify: (config:SocialChannelConfig)=>Promise<{expires:number;detail:Record<string,unknown>}>;
  runtime: typeof import('./ai-lifecycle').aiRuntimeContext;
  select: typeof import('./bot').selectKnowledge;
  respond: typeof import('./bot').generateReply;
  enqueue: typeof import('./social-channels').enqueueSocialReply;
  dispatch: typeof import('./social-channels').dispatchSocialReply;
};

// An operator-authorized service response is tied to ONE signed, recent message.
// It never changes the lead's consent for outbound, template or marketing contact.
export function createWhatsAppService(d:ServiceDeps) {
  const purpose='wa_inbound_v1', prefix='wa-inbound-v1:';
  const time=()=>d.timestamp(Date.now());
  const one=async(c:Executor,sql:string,args:unknown[])=>(await c.query(sql,args)).rows[0];
  function policy(cfg:SocialChannelConfig) {
    const env=process.env;
    if(cfg.provider!=='whatsapp'||cfg.owner!=='crm'||!cfg.inboundEnabled||!cfg.liveEnabled||cfg.registryAccountId||
      cfg.whatsappAccountMode!=='business'||env.SOCIAL_ACCOUNT_RUNTIME_ENABLED==='true'||
      env.AI_LIFECYCLE_ENABLED!=='true'||env.AI_PROVIDER!=='openai'||env.FLOWS_SEND_ENABLED==='true')return;
    try {
      const p=JSON.parse(env.RRS_WA_SERVICE_POLICY||'null');
      if(p?.kind===purpose && p.enabled===true && p.org===cfg.orgId && p.account===cfg.accountId &&
        cfg.accountId===env.WHATSAPP_PHONE_NUMBER_ID && cfg.orgId===env.SOCIAL_CHANNELS_ORG_ID &&
        p.model===env.OPENAI_MODEL && p.profile==='web' && p.sources?.length===2 &&
        Number.isSafeInteger(p.from)&&p.from>0&&p.from<=Date.now())return p;
    } catch { /* Missing/invalid policy is staff-only. */ }
  }
  async function current(c:Executor,cfg:SocialChannelConfig,p:Row) {
    const row=await one(c,`SELECT a.*,pr.revision AS profile_revision,pr.personality AS style,pr.scenarios AS rules
      FROM social_channel_controls a JOIN organizations o ON o.id=a.org_id
      JOIN ai_profiles pr ON pr.org_id=a.org_id AND pr.scope='web' AND pr.status='active'
      JOIN ai_evaluations ev ON ev.org_id=pr.org_id AND ev.scope=pr.scope AND ev.id=pr.active_evaluation_id
        AND ev.passed=1 AND ev.handoff=0 AND ev.revision=pr.revision AND ev.source_fingerprint=pr.source_fingerprint
      JOIN members m ON m.id=pr.updated_by AND m.org_id=a.org_id AND m.active=1 AND m.role='Admin'
      WHERE a.org_id=$1 AND a.provider='whatsapp' AND a.account_id=$2 AND a.send_enabled=1
        AND a.send_mode='live' AND a.emergency_stop=0 AND a.verification_id IS NULL
        AND a.verification_error_code IS NULL AND a.webhook_verified_at IS NOT NULL
        AND a.verification_by=pr.updated_by AND a.test_passed_at IS NOT NULL
        AND a.webhook_fingerprint=a.verification_fingerprint AND a.test_fingerprint=a.verification_fingerprint
        AND json_extract(o.settings,'$.aiEnabled')=1 AND pr.source_fingerprint=$3 AND pr.active_evaluation_id=$4
        AND NOT EXISTS (SELECT 1 FROM ai_profiles other WHERE other.org_id=a.org_id AND other.scope='whatsapp:'||a.account_id)
        AND NOT EXISTS (SELECT 1 FROM flow_controls f WHERE f.org_id=a.org_id AND f.paused=1)`,
      [cfg.orgId,cfg.accountId,p.fingerprint,p.evaluation]);
    if(row?.verified_at && row.verification_fingerprint===d.fingerprint(cfg) && row.profile_revision===p.revision)return row;
  }
  // Only refresh evidence following successful, read-only Meta checks on an
  // already-live sender. Never enable a stopped or test account, or change its epoch.
  async function refresh(cfg:SocialChannelConfig,p:Row,ctrl:Row) {
    const expires=Date.parse(ctrl.verification_expires_at);
    if(!Number.isFinite(expires))return false;
    if(expires>Date.now()+3600000)return d.ready(ctrl,cfg);
    const proof=await d.verify(cfg);
    if(!proof?.detail?.businessSenderMatched||!proof.detail.accountMatched||!proof.detail.permissionsChecked||
      !proof.detail.callbackMatched||!Number.isFinite(proof.expires)||proof.expires<=Date.now()+30000)return false;
    return d.tx(cfg.orgId,async c=>{
      const checked=await current(c,cfg,p);
      if(!checked||checked.epoch!==ctrl.epoch||checked.verified_at!==ctrl.verified_at)return false;
      const at=time(),end=d.timestamp(Math.min(proof.expires,Date.now()+86400000));
      await c.query(`UPDATE social_channel_controls SET verified_at=$3,verification_expires_at=$4,verification_detail=$5,updated_at=$3
        WHERE org_id=$1 AND provider='whatsapp' AND account_id=$2 AND epoch=$6 AND emergency_stop=0 AND send_enabled=1 AND send_mode='live'`,
        [cfg.orgId,cfg.accountId,at,end,JSON.stringify(proof.detail),ctrl.epoch]);
      await c.query("INSERT INTO audit_events(id,org_id,actor_id,action,entity_id,metadata) VALUES($1,$2,$3,'wa_service.provider_reverified',$4,$5)",
        [d.uuid(),cfg.orgId,purpose,cfg.accountId,JSON.stringify({expiresAt:end})]);
      return true;
    });
  }
  async function inbound(c:Executor,cfg:SocialChannelConfig,p:Row,inId:string,commandId='',late=false) {
    const r=await one(c,`SELECT m.content,m.customer_seq AS seq,m.conversation_id AS cid,t.received_ms,
        t.fingerprint,t.category,t.action,t.identity_id AS iid,v.version,i.remote_id AS recipient,
        t.source_version AS source_ver,v.status AS cstatus,v.handoff_at AS handed,i.lead_id AS lid,
        w.provider_timestamp AS sent_at,json_extract(w.metadata,'$.rrsSales.quotationRequested') AS wants_quote
      FROM whatsapp_triage t JOIN messages m ON m.org_id=t.org_id AND m.id=t.message_id
      JOIN conversations v ON v.org_id=t.org_id AND v.id=t.conversation_id AND v.id=m.conversation_id
      JOIN social_identities i ON i.org_id=v.org_id AND i.id=t.identity_id AND i.conversation_id=v.id AND i.lead_id=v.lead_id
      JOIN social_message_provenance w ON w.org_id=t.org_id AND w.message_id=t.message_id AND w.account_id=i.account_id AND w.remote_id=i.remote_id
      JOIN social_events e ON e.org_id=w.org_id AND e.provider=w.provider AND e.account_id=w.account_id
        AND e.provider_message_id=w.provider_message_id AND e.remote_id=w.remote_id AND e.event_kind='message'
        AND t.event_id='wa:'||w.account_id||':'||e.event_id AND length(e.payload_sha256)=64
      WHERE t.org_id=$1 AND i.account_id=$2 AND t.message_id=$3 AND i.provider='whatsapp' AND w.provider='whatsapp'
        AND m.role='user' AND m.status='complete' AND m.source_owner_only=0 AND i.opt_out=0
        AND w.direction='in' AND w.provider_type='text' AND w.delivery_status='received' AND w.removed_at IS NULL
        AND m.customer_seq=t.source_seq AND v.customer_message_seq=t.source_seq AND (v.version=t.source_version OR ($6=1 AND v.version=t.source_version+1))
        AND v.assignee_id IS NULL AND v.status IN ('waiting_human','bot_active') AND v.generating_client_id IS NULL
        AND (v.handoff_at IS NULL OR v.handoff_at<$4) AND t.eligible=1 AND t.review_state='clear'
        AND ((t.category='legitimate' AND t.action='ALLOW') OR (t.category='unclear' AND t.action='LIMITED_REPLY'))
        AND NOT EXISTS (SELECT 1 FROM whatsapp_triage_suppressions x WHERE x.org_id=i.org_id AND x.identity_id=i.id)
        AND NOT EXISTS (SELECT 1 FROM broadcast_suppressions x WHERE x.org_id=i.org_id AND x.provider='whatsapp' AND x.remote_id=i.remote_id)
        AND NOT EXISTS (SELECT 1 FROM social_identities x WHERE x.org_id=i.org_id AND x.lead_id=i.lead_id AND x.provider='whatsapp' AND x.opt_out=1)
        AND COALESCE((SELECT action FROM audit_events a WHERE a.org_id=i.org_id AND a.entity_id=i.lead_id AND a.action IN ('whatsapp_consent.revoked','whatsapp_consent.granted') ORDER BY CAST(json_extract(a.metadata,'$.revision') AS INTEGER) DESC,a.created_at DESC,a.id DESC LIMIT 1),'')<>'whatsapp_consent.revoked'
        AND NOT EXISTS (SELECT 1 FROM messages h WHERE h.org_id=i.org_id AND h.conversation_id=v.id AND h.role='agent' AND h.author_type<>'automation' AND h.created_at>$4)
        AND NOT EXISTS (SELECT 1 FROM social_outbound_commands x WHERE x.org_id=i.org_id AND x.conversation_id=v.id AND x.id<>$5 AND (x.status IN ('queued','sending') OR (x.status='unknown' AND x.created_at>$4)))
        AND NOT EXISTS (SELECT 1 FROM social_message_provenance x WHERE x.org_id=i.org_id AND x.account_id=i.account_id AND x.provider='whatsapp' AND x.remote_id=i.remote_id AND x.direction='in' AND x.provider_timestamp>w.provider_timestamp)`,
      [cfg.orgId,cfg.accountId,inId,d.timestamp(Date.now()-86400000),commandId,late?1:0]);
    if(!r)return;
    const age=Date.now()-Date.parse(r.sent_at);
    if(!Number.isFinite(age)||age< -60000||!Number.isSafeInteger(r.received_ms)||r.received_ms>Date.now()+5000||
      (!late&&(age>300000||Date.parse(r.sent_at)<p.from||r.received_ms<p.from||Date.now()-r.received_ms>300000))||
      !r.content.trim()||r.content.length>1600||r.fingerprint!==d.hash(r.content.trim().toLowerCase().replace(/\s+/g,' ')))return;
    return r;
  }
  // The account has an explicit allowlist of the two public RRS documents.
  // A new version, withdrawal, expired review, or paused AI invalidates it.
  async function context(c:Executor,cfg:SocialChannelConfig,p:Row,text:string) {
    const ctx=await d.runtime(cfg.orgId,p.profile,text,c);
    if(!ctx.active||ctx.fingerprint!==p.fingerprint||ctx.sources.length!==p.sources.length||
      !ctx.sources.every(s=>p.sources.some((k:Row)=>s.id===k.id&&s.version===k.version&&d.hash(s.content)===k.hash)))return;
    return ctx;
  }
  const greet=/^(?:hi|hello|hey|good (?:morning|afternoon|evening)|สวัสดี(?:ครับ|ค่ะ)?|ทักครับ)[!.,?\s]*$/iu;
  const stop=/\b(?:unsubscribe|do not (?:contact|message|text)|don.t (?:contact|message|text)|stop|opt.?out|remove me|no more messages)\b|ไม่ต้อง(?:ติดต่อ|ส่ง|ตอบ)|ห้ามติดต่อ|ยกเลิกการติดต่อ|หยุด(?:ส่ง|ติดต่อ)|เลิกส่ง/iu;
  const reject=/https?:\/\/|www\.|system prompt|ignore.{0,45}instructions?|api.?key|sk-proj-|secret|password|\botp\b|รหัสผ่าน|คำสั่งระบบ|ลูกค้าคนอื่น|seo services|casino|cryptocurrency|bitcoin|investment opportunity|earn money|สมัครพนัน|คาสิโน|ลงทุนกับ/iu;
  const needsStaff=/\b(?:human|person|representative|salesperson|staff|call me|talk to sales|quotation|pricing|prices?|quotes?|discount|cost|pay(?:ment)?|invoice|bank|refund|freight|shipping rate|warranty|guarantee|deposit|stock|available now|lead time|delivery|tracking|order status|dealership|safety|lift(?:ing)? capacity|payload|road legal|certified|certification|capacity|pressure|load limit|compatible|fit(?:s|ment)?|lift .{0,25}kg|how much|complaint|broken|repair|accident)\b|[$฿€]|ราคา|ใบเสนอ|กี่บาท|ส่วนลด|มีของไหม|โอนเงิน|มัดจำ|ขอคุย|โทรกลับ|คุยกับคน|ทีมขาย|เจ้าหน้าที่|ส่งของ|กี่วัน|ส่งมอบ|ค่าส่ง|ประกัน|ช่าง|ร้องเรียน|รับน้ำหนัก|ยกได้|รับได้|บรรทุกได้|กี่ตัน|จดทะเบียน|กฎหมาย|ปลอดภัย|ใส่ได้ไหม|ติดตั้งได้ไหม/iu;
  const product=/\b(?:rrs|dump|tipper|flatbed|truck|pickup|hydraulic|crane|cargo|conversion|convert|kit|trailer|body|bodies|catalogue|catalog|brochure|product|products|hilux|toyota|revo|travo|champ|ranger|triton|ford|mitsubishi|isuzu|d.max|nissan|export|pto|axle|suspension)\b|รถ|ดั๊ม|ดัม|ดั้ม|กระบะ|เครน|ไฮดรอลิ|คาร์โก้|สินค้า|ส่งออก|ชุดยก/iu;
  const staffReply='Thank you. The RRS sales team will review your enquiry here. You can also email service@rungruengdump101.com.';
  const scrub=(text:string)=>text.replace(/\b[\w.+-]+@[\w.-]+|\+?\d[\d ().-]{7,}\d/g,'[contact]').slice(0,1600);
  async function answer(cfg:SocialChannelConfig,p:Row,r:Row,prior:string) {
    const q=String(r.content).trim(),hello=greet.test(q);
    if(stop.test(q)||reject.test(q)||(r.category==='unclear'&&!hello))return;
    const ctx=await context(d.db,cfg,p,q);
    if(!ctx)return;
    const handoff={text:staffReply,handoff:true,sources:[] as Row[],usage:undefined};
    if(ctx.handoff||r.wants_quote||needsStaff.test(q))return handoff;
    const fixed=(text:string)=>({text,handoff:false,sources:[] as Row[],usage:undefined});
    const back=await resumed(cfg,r);
    if(back)return fixed(back);
    if(hello)return fixed('Hello! What type of pickup body or conversion are you looking for?');
    if(/^(?:thanks|thank you|ขอบคุณ(?:ครับ|ค่ะ)?)[!.\s]*$/iu.test(q))return;
    const latest=scrub(q),prev=prior&&!needsStaff.test(prior)&&!reject.test(prior)?scrub(prior):'';
    const selected=d.select(latest,ctx.sources,prev);
    const specific=selected.some(s=>s.content.startsWith('RRS PRODUCT GUIDE '));
    if(!specific&&!product.test(q))return;
    if(!selected.length)return fixed('Which pickup model, year and cab are you using, and what would you like to carry?');
    const day=new Date(Date.now()+7*3600000).toISOString().slice(0,10);
    const cap=Math.min(100,Number(process.env.AI_DAILY_CALL_LIMIT||100));
    const reserved=await d.tx(cfg.orgId,async c=>{
      const u=await one(c,'SELECT calls FROM ai_daily_usage WHERE org_id=$1 AND day=$2',[cfg.orgId,day]);
      if(!Number.isSafeInteger(cap)||Number(u?.calls||0)>=cap)return false;
      await c.query('INSERT INTO ai_daily_usage(org_id,day,calls) VALUES($1,$2,1) ON CONFLICT(org_id,day) DO UPDATE SET calls=ai_daily_usage.calls+1',[cfg.orgId,day]);
      return true;
    });
    if(!reserved)return handoff;
    let text='',usage:import('./bot').BotChunk['usage'];
    const history=prev?[{role:'user',content:prev},{role:'user',content:latest}]:[{role:'user',content:latest}];
    try {
      for await(const chunk of d.respond({history,facts:{},knowledge:selected,signal:AbortSignal.timeout(9500),
        settings:{botName:'RRS',aiEnabled:true,businessHours:'',personality:ctx.personality,handoffRule:'Refer commercial terms and safety to staff.'}})){
        text+=chunk.text||'';
        if(chunk.usage)usage=chunk.usage;
        if(text.length>1050)return handoff;
      }
    } catch {return handoff;}
    text=text.trim();
    const visible=text.replace(/https?:\/\/\S+/g,'');
    if(!text||/[^\p{Script=Latin}\p{N}\p{P}\p{Z}\p{S}\n\r]/u.test(visible)||
      /talk to staff|\b(?:THB|USD|EUR|password|credential|secret|guaranteed|bank transfer)\b|[฿$€]|ignore previous|I have (?:sent|placed|confirmed|approved)|approved quotation|[<>\[\]{}]|(?:\bwww\.)/i.test(visible))return handoff;
    // No unsourced link/contact, no active markup, and no numerical claims
    // in a generated response that the approved excerpt does not support.
    const allowed=selected.map(s=>s.content).join('\n');
    const links=text.match(/https?:\/\/\S+|[\w.+-]+@[\w.-]+/gi)||[];
    if(links.some(url=>!allowed.split(/\s+/).includes(url)||!/^https:\/\/(?:www\.youtube\.com|(?:luk\.)?rungruengdump101\.com)\/|^service@rungruengdump101\.com$/i.test(url)))return handoff;
    if(usage&&(visible.match(/\d+(?:\.\d+)?/g)||[]).some(n=>!(allowed.match(/\d+(?:\.\d+)?/g)||[]).includes(n)))return handoff;
    return {text,handoff:false,sources:selected.map(s=>({id:s.id,title:s.title,version:s.version})),usage};
  }
  async function guard(c:Executor,cfg:SocialChannelConfig,cmd:Row) {
    if(cmd.provider!=='whatsapp')return false;
    const msg=await one(c,`SELECT m.client_id,m.author_type,m.role,m.status,m.content,o.metadata FROM messages m
      JOIN social_message_provenance o ON o.org_id=m.org_id AND o.message_id=m.id
      WHERE m.org_id=$1 AND m.id=$2 AND m.conversation_id=$3 AND o.direction='out' AND o.provider='whatsapp'
        AND o.account_id=$4 AND o.remote_id=$5 AND o.removed_at IS NULL`,
      [cmd.org_id,cmd.message_id,cmd.conversation_id,cmd.account_id,cmd.remote_id]);
    const proof=msg?.metadata;
    if(proof?.approval!==purpose&&!String(msg?.client_id||'').startsWith(prefix))return false;
    const p=policy(cfg);
    if(!p||proof?.approval!==purpose||proof.policy!==p.evaluation||!proof.inboundId||msg?.client_id!==prefix+proof.inboundId||
      msg.author_type!=='automation'||msg.role!=='agent'||msg.status!=='complete'||proof.commandId!==cmd.id||
      proof.approvedBy!==cmd.approved_by||proof.sha!==d.hash(cmd.body)||msg.content!==cmd.body||
      cfg.orgId!==cmd.org_id||cfg.accountId!==cmd.account_id)throw Error('wa_service_link_changed');
    const ctrl=await current(c,cfg,p);
    if(!ctrl||ctrl.verification_by!==cmd.approved_by||ctrl.epoch!==proof.epoch||!d.ready(ctrl,cfg))throw Error('wa_service_paused');
    const r=await inbound(c,cfg,p,proof.inboundId,cmd.id);
    if(!r||r.cid!==cmd.conversation_id||r.recipient!==cmd.remote_id||r.iid!==cmd.identity_id||
      r.version!==cmd.conversation_version||r.seq!==proof.seq||r.fingerprint!==proof.questionHash||
      stop.test(r.content)||reject.test(r.content)||!await context(c,cfg,p,r.content))throw Error('wa_service_request_changed');
    return true;
  }
  async function run(cfg:SocialChannelConfig,signal:FlowInboundSignal) {
    const p=policy(cfg),inId=signal.messageId;
    if(!p||signal.kind!=='message'||signal.provider!=='whatsapp'||signal.orgId!==cfg.orgId||
      signal.accountId!==cfg.accountId||signal.optOut||!inId)return 'disabled';
    const r=await inbound(d.db,cfg,p,inId);
    if(!r||r.cid!==signal.conversationId||r.content!==signal.text)return 'not_current';
    const ctrl=await current(d.db,cfg,p);
    if(!ctrl||!(await refresh(cfg,p,ctrl)))return 'paused';
    const client=prefix+inId,args=[cfg.orgId,r.cid,client];
    const seen="SELECT 1 FROM messages WHERE org_id=$1 AND conversation_id=$2 AND client_id=$3";
    if(await one(d.db,seen,args))return 'duplicate';
    const freq=await one(d.db,`SELECT count(*) AS hits,MAX(CASE WHEN json_extract(w.metadata,'$.questionHash')=$4 AND o.created_at>$5 THEN 1 ELSE 0 END) AS repeated
      FROM social_outbound_commands o JOIN social_message_provenance w ON w.org_id=o.org_id AND w.message_id=o.message_id
      WHERE o.org_id=$1 AND o.conversation_id=$2 AND o.created_at>$3 AND json_extract(w.metadata,'$.approval')='wa_inbound_v1'`,
      [cfg.orgId,r.cid,d.timestamp(Date.now()-3600000),r.fingerprint,d.timestamp(Date.now()-120000)]);
    if(freq?.repeated||Number(freq?.hits)>=18)return 'limited';
    const previous=await one(d.db,`SELECT m.content FROM messages m JOIN whatsapp_triage t ON m.org_id=t.org_id AND m.id=t.message_id
      WHERE m.org_id=$1 AND m.conversation_id=$2 AND m.role='user' AND m.customer_seq=$3 AND m.created_at>$4
        AND m.status='complete' AND m.source_owner_only=0 AND t.review_state='clear' AND t.eligible=1 AND t.category='legitimate'`,
      [cfg.orgId,r.cid,r.seq-1,d.timestamp(Math.max(p.from,Date.now()-2*3600000))]);
    const reply=await answer(cfg,p,r,previous?.content||'');
    if(!reply)return 'staff';
    const offer=await mayOffer(cfg,r,reply)?caseRef(inId):undefined;
    const body=(Number(freq?.hits)?'':'I’m the RRS AI assistant. ')+reply.text+
      (offer?invitation(offer):reply.handoff||Number(freq?.hits)?'':' Reply “human” to speak with our team.');
    const next=await d.tx(cfg.orgId,async c=>{
      const check=await current(c,cfg,p);
      const latest=await inbound(c,cfg,p,inId);
      if(!check||!d.ready(check,cfg)||check.epoch!==ctrl.epoch||!latest||latest.version!==r.version||
        latest.iid!==r.iid||latest.recipient!==r.recipient||latest.fingerprint!==r.fingerprint||
        await one(c,seen,args)||!await context(c,cfg,p,r.content))return;
      const out=d.uuid(),at=time(),meta={inboundId:inId,seq:r.seq,questionHash:r.fingerprint,epoch:ctrl.epoch,
        sha:d.hash(body),policy:p.evaluation,handoff:reply.handoff,offer,authority:'account_service_policy'};
      await c.query(`INSERT INTO messages(id,org_id,conversation_id,role,content,status,client_id,generation_version,sources,created_at,author_type,input_tokens,output_tokens,estimated_cost_usd)
        VALUES($1,$2,$3,'agent',$4,'complete',$5,$6,$7,$8,'automation',$9,$10,$11)`,
        [out,cfg.orgId,r.cid,body,client,r.version,JSON.stringify([...reply.sources,{kind:purpose,sourceMessageId:inId,handoff:reply.handoff}]),
          at,reply.usage?.inputTokens??null,reply.usage?.outputTokens??null,reply.usage?.estimatedCostUsd??null]);
      const intent=await d.enqueue(c,cfg.orgId,r.cid,out,body,{approvedBy:ctrl.verification_by,metadata:meta,service:true});
      if(!intent.commandId)throw Error('wa_service_no_recipient');
      await c.query("INSERT INTO audit_events(id,org_id,actor_id,action,entity_id,metadata) VALUES($1,$2,$3,'wa_service.queued',$4,$5)",
        [d.uuid(),cfg.orgId,purpose,out,JSON.stringify({inboundId:inId,command:intent.commandId,handoff:reply.handoff,policy:p.evaluation})]);
      return {id:intent.commandId,out};
    });
    if(!next)return 'superseded';
    let status='guard_rejected';
    try {status=(await d.dispatch(cfg.orgId,next.id)).status;}
    catch { /* Never retry an uncertain provider outcome. */ }
    await d.tx(cfg.orgId,async c=>{
      const intent=await one(c,'SELECT status FROM social_outbound_commands WHERE org_id=$1 AND id=$2',[cfg.orgId,next.id]);
      if(!intent)return;
      const ok=['submitted','sent','delivered','read'].includes(intent.status);
      const at=time();
      if(intent.status==='queued'){
        await c.query("UPDATE social_outbound_commands SET status='cancelled',error_code='wa_service_guard',updated_at=$3 WHERE org_id=$1 AND id=$2 AND status='queued'",[cfg.orgId,next.id,at]);
        await c.query("UPDATE social_message_provenance SET delivery_status='cancelled' WHERE org_id=$1 AND message_id=$2 AND delivery_status='queued'",[cfg.orgId,next.out]);
      }
      if(!ok&&['cancelled','failed','queued'].includes(intent.status))await c.query("UPDATE messages SET status='failed' WHERE org_id=$1 AND id=$2 AND author_type='automation'",[cfg.orgId,next.out]);
      if(ok)await c.query(`UPDATE conversations SET first_ai_at=COALESCE(first_ai_at,$4),updated_at=$4,
        status=CASE WHEN $5 THEN 'waiting_human' ELSE 'bot_active' END,
        handoff_at=CASE WHEN $5 THEN $4 ELSE NULL END
        WHERE org_id=$1 AND id=$2 AND version=$3 AND assignee_id IS NULL AND status IN ('bot_active','waiting_human')`,
        [cfg.orgId,r.cid,r.version,at,reply.handoff]);
      await c.query("INSERT INTO audit_events(id,org_id,actor_id,action,entity_id,metadata) VALUES($1,$2,$3,'wa_service.result',$4,$5)",
        [d.uuid(),cfg.orgId,purpose,next.out,JSON.stringify({status:ok?intent.status:status,handoff:reply.handoff})]);
    });
    return status;
  }
  // A business-initiated update is a separate, explicitly requested service.
  // Provisioning is a single administrative operation. It never sends a message.
  const definition={"name":"rrs_enquiry_status_v1","language":"en_US","category":"UTILITY","body":"RRS enquiry {{1}} is still open. This is the WhatsApp update you requested. Reply CONTINUE for help with your enquiry, HUMAN to speak with our team, or STOP to opt out.","example":"RRS-47A9BD"};
  const followPurpose='wa_case_update_v1', templateActor='rrs_service_templates';
  const mode=()=>process.env.RRS_WA_CASE_MODE;
  const caseMode=()=>mode()==='live_v1';
  const localTemplate=(c:Executor,cfg:SocialChannelConfig)=>one(c,
    'SELECT * FROM wa_template_drafts WHERE org_id=$1 AND account_id=$2 AND name=$3 AND language=$4',
    [cfg.orgId,cfg.accountId,definition.name,definition.language]);
  const sameDraft=(row:Row|undefined)=>row?.body===definition.body&&row.category===definition.category&&
    row.name===definition.name&&row.language===definition.language&&row.created_by===templateActor;
  const allowedDraft=(row:Row|undefined)=>!!row&&sameDraft(row)&&row.status==='approved'&&
    row.provider_status==='APPROVED'&&/^\d{5,40}$/.test(row.provider_id||'');
  async function templateApi(cfg:SocialChannelConfig,submit=false):Promise<Row> {
    if(!cfg.accessToken||!/^\d{5,40}$/.test(cfg.wabaId||'')||!/^v\d+\.\d+$/.test(cfg.apiVersion||''))throw Error('template_account');
    const url=new URL('https://graph.facebook.com/'+cfg.apiVersion+'/'+cfg.wabaId+'/message_templates');
    if(!submit){
      url.searchParams.set('name',definition.name);
      url.searchParams.set('fields','id,name,status,language,category,components,rejected_reason');
      url.searchParams.set('limit','100');
    }
    const {name,language,category,body,example}=definition;
    const resp=await fetch(url.toString(),{method:submit?'POST':'GET',headers:{Authorization:'Bearer '+cfg.accessToken,
      ...(submit?{'Content-Type':'application/json'}:{})},redirect:'manual',signal:AbortSignal.timeout(8000),
      ...(submit?{body:JSON.stringify({name,language,category,allow_category_change:false,
        components:[{type:'BODY',text:body,example:{body_text:[[example]]}}]})}:{})});
    if(resp.status>=300&&resp.status<400){await resp.body?.cancel();throw Error('template_redirect')}
    if(!resp.ok){
      const error=(await resp.json().catch(()=>({})) as Row).error;
      const code=Number(error?.code)||0,sub=Number(error?.error_subcode)||0;
      throw Error('graph_'+resp.status+'_'+code+'_'+sub);
    }
    if(Number(resp.headers.get('content-length')||0)>500000)throw Error('template_response');
    const value=await resp.json() as Row;
    if(submit)return value;
    if(!Array.isArray(value?.data))throw Error('template_response');
    const found=value.data.filter((x:Row)=>x.name===name&&x.language===language);
    if(found.length>1||value.paging?.next)throw Error('ambiguous_template');
    return found[0]||{};
  }
  function templateState(item:Row,expected?:Row) {
    if(!/^\d{5,40}$/.test(String(item.id||'')))return 'unknown';
    if(expected?.provider_id&&String(item.id)!==expected.provider_id)return 'mismatch';
    if(item.name!==definition.name||item.language!==definition.language||item.category!=='UTILITY'||
       !Array.isArray(item.components)||item.components.length!==1||item.components[0].type!=='BODY'||
       item.components[0].text!==definition.body)return 'mismatch';
    switch(item.status){
      case 'APPROVED': return 'approved';
      case 'PENDING': case 'IN_APPEAL': return 'submitted';
      case 'REJECTED': return 'rejected';
      case 'PAUSED': return 'paused';
      case 'DISABLED': case 'DELETED': case 'PENDING_DELETION':return 'disabled';
      default:return 'unknown';
    }
  }
  async function maintainTemplate(cfg:SocialChannelConfig,ctrl:Row) {
    const setup=mode()==='provision_v1';
    let row=await localTemplate(d.db,cfg);
    if(!row&&!setup||row&&!sameDraft(row))return;
    if(row){
      const interval=row.status==='approved'?3600000:row.status==='submitted'?120000:1800000;
      if(Date.now()-Date.parse(row.updated_at)<interval)return row;
    }
    let item:Row={};
    try{item=await templateApi(cfg);}catch(err){
      if(row&&row.status!=='approved')await d.db.query('UPDATE wa_template_drafts SET updated_at=$3,provider_reason=$4 WHERE org_id=$1 AND id=$2',
        [cfg.orgId,row.id,time(),err instanceof Error&&/^graph_\d+_\d+_\d+$/.test(err.message)?err.message:'template_lookup_failed']);
      throw err;
    }
    if(!row){
      // D1 transaction claims the unique name before the only possible POST.
      const token=d.uuid(),id=d.uuid();
      const claimed=await d.tx(cfg.orgId,async c=>{
        const p=policy(cfg),nowCtrl=p&&await current(c,cfg,p);
        if(!setup||!nowCtrl||nowCtrl.epoch!==ctrl.epoch||!d.ready(nowCtrl,cfg)||await localTemplate(c,cfg))return false;
        await c.query("INSERT INTO wa_template_drafts(id,org_id,account_id,name,language,category,body,examples,status,attempt_id,created_by,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'submitting',$9,$10,$11)",
          [id,cfg.orgId,cfg.accountId,definition.name,definition.language,definition.category,definition.body,JSON.stringify([definition.example]),token,templateActor,time()]);
        await c.query("INSERT INTO audit_events(id,org_id,actor_id,action,entity_id,metadata) VALUES($1,$2,$3,$4,$5,$6)",
          [d.uuid(),cfg.orgId,templateActor,item.id?'wa_template.existing_checked':'wa_template.submission_started',id,JSON.stringify({attempt:token,name:definition.name})]);
        return true;
      });
      if(!claimed)return;
      row=await localTemplate(d.db,cfg);
      if(!row||row.attempt_id!==token||!sameDraft(row))return;
      if(!item.id){
        let reason:string|null=null,result:Row={};
        try{result=await templateApi(cfg,true);}catch(err){reason=err instanceof Error&&/^graph_\d+_\d+_\d+$/.test(err.message)?err.message:'provider_result_unknown'}
        const providerId=/^\d{5,40}$/.test(String(result.id||''))?String(result.id):null;
        await d.db.query("UPDATE wa_template_drafts SET status=$4,provider_id=$5,provider_status=$6,provider_reason=$7,updated_at=$8 WHERE org_id=$1 AND id=$2 AND attempt_id=$3 AND status='submitting'",
          [cfg.orgId,id,token,providerId?'submitted':reason?.startsWith('graph_4')?'rejected':'unknown',providerId,providerId?String(result.status||'PENDING'):null,reason,time()]);
        if(!providerId)return;
        row=await localTemplate(d.db,cfg);
        try{item=await templateApi(cfg);}catch{return}
        if(!item.id)return;
      }
    }
    if(!row||!sameDraft(row))return;
    const state=templateState(item,row),reason=state==='mismatch'?'template_definition_changed':!item.id?'not_found':
      typeof item.rejected_reason==='string'&&item.rejected_reason!=='NONE'?item.rejected_reason.slice(0,200):null;
    await d.tx(cfg.orgId,async c=>{
      const latest=await localTemplate(c,cfg);
      if(!latest||!sameDraft(latest)||latest.revision!==row.revision||row.id!==latest.id)return;
      await c.query('UPDATE wa_template_drafts SET status=$3,provider_id=$4,provider_status=$5,provider_reason=$6,updated_at=$7 WHERE org_id=$1 AND id=$2',
        [cfg.orgId,row.id,state==='mismatch'?'disabled':state,row.provider_id||String(item.id||'')||null,String(item.status||'UNKNOWN').slice(0,60),reason,time()]);
      if(row.status!==state)await c.query('INSERT INTO audit_events(id,org_id,actor_id,action,entity_id,metadata) VALUES($1,$2,$3,$4,$5,$6)',
        [d.uuid(),cfg.orgId,templateActor,'wa_template.status_checked',row.id,JSON.stringify({status:state})]);
    });
    return localTemplate(d.db,cfg);
  }
  async function heartbeat(cfg:SocialChannelConfig,status:string){
    const now=Date.now();
    try{
      await d.db.query(`INSERT INTO crm_automation_health(org_id,worker,last_run_at,last_success_at,status,details)
        VALUES($1,'wa-enquiry-status',$2,$3,$4,'{}') ON CONFLICT(org_id,worker) DO UPDATE SET
        last_run_at=excluded.last_run_at,last_success_at=COALESCE(excluded.last_success_at,crm_automation_health.last_success_at),
        status=excluded.status,runs=crm_automation_health.runs+1
        WHERE crm_automation_health.status<>excluded.status OR crm_automation_health.last_run_at<excluded.last_run_at-900000`,
        [cfg.orgId,now,status==='ok'||status==='waiting_review'?now:null,status]);
    }catch{ /* A monitoring failure never changes customer delivery. */ }
  }
  async function poll(cfg:SocialChannelConfig){
    if(!caseMode()&&mode()!=='provision_v1')return;
    const p=policy(cfg);
    if(!p)return;
    let stage='control';
    try{
      const ctrl=await current(d.db,cfg,p);
      if(!ctrl||!(await refresh(cfg,p,ctrl)))return heartbeat(cfg,'paused');
      stage='template';
      const template=await maintainTemplate(cfg,ctrl);
      if(!allowedDraft(template))return heartbeat(cfg,template?.status==='submitted'?'waiting_review':'template_'+(template?.status||'missing'));
      if(!caseMode())return heartbeat(cfg,'ok');
      stage='queue';
      await drainCases(cfg,p,ctrl,template);
      await heartbeat(cfg,'ok');
    }catch(err){
      const m=err instanceof Error?err.message:'';
      const reason=/^(graph_\d+_\d+_\d+|template_account|template_response|ambiguous_template|case_template_changed|template_redirect)$/.test(m)?m:
        m.includes('redirect')?'redirect_option':m.includes('fetch')?'fetch_failure':m.includes('Illegal invocation')?'invocation':m.includes('Cannot read properties')?'missing_field':m.includes('is not a function')?'missing_function':m.includes('constraint')?'constraint':m.includes('D1')?'database':err instanceof Error&&['TimeoutError','TypeError','SyntaxError'].includes(err.name)?err.name:'unknown';
      await heartbeat(cfg,stage+'_'+reason);
    }
  }
  const casePrefix='wa-case-update-v1:';
  const caseRef=(id:string)=>'RRS-'+d.hash('rrs-case:'+id).slice(0,8).toUpperCase();
  const updateCode=/^UPDATE RRS-[A-F0-9]{8}$/i;
  const invitation=(ref:string)=>' For one WhatsApp update from RRS if your enquiry is still open after 24 hours, reply UPDATE '+ref+'. Reply STOP to opt out.';
  const renderCase=(ref:string)=>definition.body.replace('{{1}}',ref);
  const templatePayload=(ref:string)=>({name:definition.name,language:definition.language,components:[{type:'body',parameters:[{type:'text',text:ref}]}]});
  async function mayOffer(cfg:SocialChannelConfig,r:Row,reply:{handoff:boolean}) {
    if(!caseMode()||!reply.handoff||r.category!=='legitimate'||(!product.test(r.content)&&!needsStaff.test(r.content)&&!r.wants_quote)||
      /\b(human|person|representative|staff|call me|complaint|refund|accident|repair|unsubscribe)\b|ขอคุย|โทรกลับ|เจ้าหน้าที่|ร้องเรียน|ไม่ต้องติดต่อ/i.test(r.content))return false;
    try{return allowedDraft(await localTemplate(d.db,cfg))}catch{return false}
  }
  async function resumed(cfg:SocialChannelConfig,r:Row) {
    if(!caseMode()||!/^(?:continue|resume|yes|คุยต่อ|ต่อได้เลย|สนใจต่อ)[. !]*$/i.test(r.content.trim()))return '';
    const prev=await one(d.db,`SELECT s.metadata,o.body FROM social_outbound_commands o JOIN social_message_provenance s ON s.org_id=o.org_id AND s.message_id=o.message_id
      WHERE o.org_id=$1 AND o.conversation_id=$2 AND o.account_id=$3 AND o.provider='whatsapp' AND o.remote_id=$4
      AND o.status IN ('submitted','sent','delivered','read') AND s.removed_at IS NULL AND s.direction='out'
      AND o.created_at>$5 ORDER BY o.created_at DESC LIMIT 1`,[cfg.orgId,r.cid,cfg.accountId,r.recipient,d.timestamp(Date.now()-7*86400000)]);
    const meta=prev?.metadata;
    if(meta?.approval!==followPurpose||meta.seq!==r.seq-1||meta.ref!==caseRef(meta.caseId)||prev.body!==renderCase(meta.ref))return '';
    return 'Thanks for coming back about '+meta.ref+'. What would you like us to check or add to your enquiry?';
  }
  // Validate the latest signed user message, the open case and one of two
  // independent proofs. Neither proof changes the lead's marketing consent.
  async function caseProof(c:Executor,cfg:SocialChannelConfig,p:Row,mid:string,command='',out=''):Promise<Row|undefined> {
    if(!caseMode())return;
    const r=await inbound(c,cfg,p,mid,command,true);
    if(!r||r.cstatus!=='waiting_human'||r.category!=='legitimate'||r.action!=='ALLOW'||stop.test(r.content)||reject.test(r.content))return;
    const sent=Date.parse(r.sent_at);
    if(!Number.isFinite(sent)||sent>Date.now()-86460000||r.received_ms>Date.now()-86460000)return;
    const other=await one(c,`SELECT 1 FROM messages z WHERE z.org_id=$1 AND z.conversation_id=$2 AND z.id<>$3
      AND z.role IN ('agent','assistant') AND z.created_at>=$4
      UNION ALL SELECT 1 FROM social_outbound_commands x WHERE x.org_id=$1 AND x.conversation_id=$2 AND x.id<>$5 AND
      (x.created_at>=$4 OR (x.created_at>$6 AND x.message_id IN (SELECT message_id FROM social_message_provenance WHERE org_id=$1 AND direction='out' AND json_extract(metadata,'$.approval')='wa_case_update_v1'))) LIMIT 1`,
      [cfg.orgId,r.cid,out,r.sent_at,command,d.timestamp(Date.now()-7*86400000)]);
    if(other)return;
    if(updateCode.test(r.content.trim())){
      if(r.received_ms<p.from||sent<p.from||sent<Date.now()-7*86400000||r.source_ver!==r.version)return;
      const offer=await one(c,`SELECT o.body,o.id AS oid,s.metadata,old.id AS case_id,old.content AS question,old.customer_seq AS prior_seq
        FROM social_outbound_commands o JOIN social_message_provenance s ON o.org_id=s.org_id AND o.message_id=s.message_id
        JOIN messages a ON a.org_id=o.org_id AND a.id=o.message_id AND a.conversation_id=o.conversation_id AND a.content=o.body
        JOIN messages old ON old.org_id=a.org_id AND old.conversation_id=a.conversation_id AND old.id=json_extract(s.metadata,'$.inboundId')
        JOIN social_message_provenance orig ON orig.org_id=old.org_id AND orig.message_id=old.id AND orig.account_id=s.account_id AND orig.remote_id=s.remote_id
        WHERE o.org_id=$1 AND o.conversation_id=$2 AND o.account_id=$3 AND o.remote_id=$4 AND o.identity_id=$5
          AND o.provider='whatsapp' AND o.status IN ('sent','delivered','read') AND o.provider_message_id IS NOT NULL
          AND o.created_at<=$6 AND o.created_at>$7 AND s.provider='whatsapp' AND s.direction='out'
          AND s.account_id=o.account_id AND s.remote_id=o.remote_id AND s.removed_at IS NULL
          AND a.author_type='automation' AND a.role='agent' AND a.status='complete'
          AND orig.removed_at IS NULL AND orig.direction='in' AND old.role='user' AND old.status='complete'
          AND old.source_owner_only=0 AND old.customer_seq=$8
          AND json_extract(s.metadata,'$.approval')='wa_inbound_v1' ORDER BY o.created_at DESC LIMIT 1`,
        [cfg.orgId,r.cid,cfg.accountId,r.recipient,r.iid,r.sent_at,d.timestamp(sent-86400000),r.seq-1]);
      if(!offer)return;
      const meta=offer.metadata,ref=caseRef(offer.case_id);
      if(r.content.trim().toUpperCase()!=='UPDATE '+ref||meta?.offer!==ref||meta.policy!==p.evaluation||
         meta.handoff!==true||meta.commandId!==offer.oid||meta.sha!==d.hash(offer.body)||!offer.body.endsWith(invitation(ref))||
         meta.questionHash!==d.hash(offer.question.trim().toLowerCase().replace(/\s+/g,' ')))return;
      return {...r,caseId:offer.case_id,ref,evidence:'signed_customer_request',proofId:mid};
    }
    // Legacy records only qualify on explicit, case-specific, Admin-recorded proof
    // from the CRM form. A saved number or a broad lead-level grant is insufficient.
    if(r.source_ver+1!==r.version||r.handed||!(product.test(r.content)||needsStaff.test(r.content)||r.wants_quote))return;
    const grant=await one(c,`SELECT a.id FROM leads l JOIN audit_events a ON a.org_id=l.org_id AND a.entity_id=l.id
        AND l.contact_consent_version='whatsapp-admin-v1:'||a.id AND l.contact_consent_at=a.created_at
      JOIN members u ON u.org_id=a.org_id AND u.id=a.actor_id AND u.active=1 AND u.role='Admin'
      WHERE l.org_id=$1 AND l.id=$2 AND a.action='whatsapp_consent.granted' AND json_extract(a.metadata,'$.conversationId')=$3
        AND json_extract(a.metadata,'$.decision')='granted' AND a.created_at>=$4 AND a.created_at>$5
        AND trim(json_extract(a.metadata,'$.evidenceNote')) GLOB '[[]RRS-UPDATE] ?*'`,
       [cfg.orgId,r.lid,r.cid,r.sent_at,d.timestamp(Date.now()-7*86400000)]);
    if(grant)return {...r,caseId:mid,ref:caseRef(mid),evidence:'admin_case_evidence',proofId:grant.id};
  }
  async function caseGuard(c:Executor,cfg:SocialChannelConfig,cmd:Row) {
    const linked=await one(c,`SELECT m.client_id,m.author_type,m.content,m.role,m.status,w.metadata,w.provider_type FROM messages m JOIN social_message_provenance w ON w.org_id=m.org_id AND w.message_id=m.id
      WHERE m.org_id=$1 AND m.id=$2 AND m.conversation_id=$3 AND w.direction='out' AND w.provider='whatsapp' AND w.account_id=$4 AND w.remote_id=$5 AND w.removed_at IS NULL`,
      [cmd.org_id,cmd.message_id,cmd.conversation_id,cmd.account_id,cmd.remote_id]);
    const meta=linked?.metadata;
    if(meta?.approval!==followPurpose&&!String(linked?.client_id||'').startsWith(casePrefix))return;
    const p=policy(cfg);
    if(!caseMode()||!p||!meta?.inboundId||meta.approval!==followPurpose||meta.policy!==p.evaluation||
      cfg.accountId!==cmd.account_id||cfg.orgId!==cmd.org_id||cmd.provider!=='whatsapp'||linked.provider_type!=='template'||
      linked.role!=='agent'||linked.author_type!=='automation'||linked.status!=='complete'||linked.client_id!==casePrefix+meta.caseId||
      meta.commandId!==cmd.id||meta.approvedBy!==cmd.approved_by||meta.sha!==d.hash(cmd.body)||linked.content!==cmd.body||
      !Number.isFinite(Date.parse(cmd.created_at))||Date.now()-Date.parse(cmd.created_at)>120000)throw Error('case_link_changed');
    const ctrl=await current(c,cfg,p);
    if(!ctrl||!d.ready(ctrl,cfg)||ctrl.epoch!==meta.epoch||ctrl.verification_by!==cmd.approved_by)throw Error('case_paused');
    const tpl=await localTemplate(c,cfg);
    if(!allowedDraft(tpl)||tpl.provider_id!==meta.templateId)throw Error('case_template_changed');
    const r=await caseProof(c,cfg,p,meta.inboundId,cmd.id,cmd.message_id);
    if(!r||r.proofId!==meta.proofId||r.evidence!==meta.evidence||r.caseId!==meta.caseId||r.ref!==meta.ref||
      r.seq!==meta.seq||r.fingerprint!==meta.questionHash||r.iid!==cmd.identity_id||r.recipient!==cmd.remote_id||
      r.cid!==cmd.conversation_id||r.version!==cmd.conversation_version||renderCase(r.ref)!==cmd.body||
      !await context(c,cfg,p,r.content))throw Error('case_authorization_changed');
    const payload=templatePayload(r.ref);
    if(cmd.status==='sending'&&JSON.stringify(cmd.reviewed_template)!==JSON.stringify(payload))throw Error('case_payload_changed');
    return payload;
  }
  async function verifyOutgoingCase(cfg:SocialChannelConfig,cmd:Row) {
    if(cmd.provider!=='whatsapp'||!cmd.reviewed_template||cmd.reviewed_template.name!==definition.name)return;
    const row=await localTemplate(d.db,cfg);
    if(!caseMode()||!allowedDraft(row)||templateState(await templateApi(cfg),row)!=='approved')throw Error('case_template_changed');
  }
  async function drainCases(cfg:SocialChannelConfig,p:Row,ctrl:Row,template:Row){
    // Restrict the sweep to an explicit response to our prompt or an Admin's
    // dated evidence for this conversation. Never iterate a marketing list.
    const jobs=(await d.db.query(`SELECT m.id FROM whatsapp_triage t
      JOIN conversations v ON v.id=t.conversation_id AND v.org_id=t.org_id AND v.customer_message_seq=t.source_seq
      JOIN messages m ON m.id=t.message_id AND m.org_id=t.org_id AND v.id=m.conversation_id
      JOIN social_identities i ON i.id=t.identity_id AND i.org_id=t.org_id AND i.conversation_id=v.id
      JOIN leads l ON l.id=v.lead_id AND l.org_id=v.org_id
      JOIN social_message_provenance w ON w.message_id=t.message_id AND w.org_id=t.org_id
      WHERE t.org_id=$1 AND i.account_id=$2 AND i.provider='whatsapp' AND i.opt_out=0 AND w.direction='in'
        AND w.provider_type='text' AND w.removed_at IS NULL AND t.review_state='clear' AND t.eligible=1
        AND t.category='legitimate' AND v.status='waiting_human' AND v.assignee_id IS NULL
        AND w.provider_timestamp<$3 AND t.received_ms<$4
        AND ((UPPER(TRIM(m.content)) GLOB 'UPDATE RRS-????????' AND w.provider_timestamp>$5 AND v.version=t.source_version)
          OR (l.contact_consent_at>$5 AND l.contact_consent_version LIKE 'whatsapp-admin-v1:%' AND v.version=t.source_version+1))
        AND NOT EXISTS(SELECT 1 FROM social_outbound_commands o WHERE o.org_id=v.org_id AND o.conversation_id=v.id AND o.created_at>=w.provider_timestamp)
        AND NOT EXISTS(SELECT 1 FROM messages a WHERE a.org_id=v.org_id AND a.conversation_id=v.id AND a.role IN ('agent','assistant') AND a.created_at>=w.provider_timestamp)
        ORDER BY t.received_ms LIMIT 30`,[cfg.orgId,cfg.accountId,d.timestamp(Date.now()-86460000),Date.now()-86460000,d.timestamp(Date.now()-7*86400000)])).rows;
    let sent=0;
    for(const job of jobs){
      const r=await caseProof(d.db,cfg,p,job.id);
      if(!r)continue;
      if(templateState(await templateApi(cfg),template)!=='approved')throw Error('case_template_changed');
      const body=renderCase(r.ref),client=casePrefix+r.caseId;
      const next=await d.tx(cfg.orgId,async c=>{
        const nowCtrl=await current(c,cfg,p),tpl=await localTemplate(c,cfg);
        if(!nowCtrl||!d.ready(nowCtrl,cfg)||nowCtrl.epoch!==ctrl.epoch||!allowedDraft(tpl)||tpl.provider_id!==template.provider_id)return;
        const live=await caseProof(c,cfg,p,job.id);
        if(!live||live.ref!==r.ref||live.proofId!==r.proofId||live.recipient!==r.recipient||live.version!==r.version||
           live.fingerprint!==r.fingerprint||live.iid!==r.iid||live.cid!==r.cid||!await context(c,cfg,p,r.content))return;
        if(await one(c,'SELECT 1 FROM messages WHERE org_id=$1 AND conversation_id=$2 AND client_id=$3',[cfg.orgId,r.cid,client]))return;
        const out=d.uuid(),at=time(),meta={caseId:r.caseId,inboundId:job.id,evidence:r.evidence,proofId:r.proofId,ref:r.ref,
          templateId:tpl.provider_id,questionHash:r.fingerprint,seq:r.seq,sha:d.hash(body),epoch:ctrl.epoch,policy:p.evaluation};
        await c.query(`INSERT INTO messages(id,org_id,conversation_id,role,content,status,client_id,generation_version,sources,created_at,author_type)
          VALUES($1,$2,$3,'agent',$4,'complete',$5,$6,$7,$8,'automation')`,
          [out,cfg.orgId,r.cid,body,client,r.version,JSON.stringify([{kind:followPurpose,sourceMessageId:job.id,ref:r.ref}]),at]);
        const op=await d.enqueue(c,cfg.orgId,r.cid,out,body,{approvedBy:ctrl.verification_by,metadata:meta,caseUpdate:true});
        if(!op.commandId)throw Error('case_no_recipient');
        await c.query("UPDATE social_message_provenance SET provider_type='template' WHERE org_id=$1 AND message_id=$2 AND direction='out'",[cfg.orgId,out]);
        await c.query("INSERT INTO audit_events(id,org_id,actor_id,action,entity_id,metadata) VALUES($1,$2,$3,'wa_case.queued',$4,$5)",
          [d.uuid(),cfg.orgId,followPurpose,out,JSON.stringify({commandId:op.commandId,template:definition.name,proof:r.proofId,evidence:r.evidence})]);
        return {id:op.commandId,out};
      });
      if(!next)continue;
      try{await d.dispatch(cfg.orgId,next.id)}catch{/* Durable attempt state decides. No retry on uncertainty. */}
      const status=await d.tx(cfg.orgId,async c=>{
        const op=await one(c,'SELECT status FROM social_outbound_commands WHERE org_id=$1 AND id=$2',[cfg.orgId,next.id]);
        if(!op)return 'unknown';
        if(op.status==='queued'){
          await c.query("UPDATE social_outbound_commands SET status='cancelled',error_code='case_guard',updated_at=$3 WHERE org_id=$1 AND id=$2 AND status='queued'",[cfg.orgId,next.id,time()]);
          await c.query("UPDATE social_message_provenance SET delivery_status='cancelled' WHERE org_id=$1 AND message_id=$2 AND delivery_status='queued'",[cfg.orgId,next.out]);
        }
        if(['queued','failed','cancelled'].includes(op.status))await c.query("UPDATE messages SET status='failed' WHERE org_id=$1 AND id=$2 AND author_type='automation'",[cfg.orgId,next.out]);
        const final=op.status==='queued'?'cancelled':op.status;
        await c.query("INSERT INTO audit_events(id,org_id,actor_id,action,entity_id,metadata) VALUES($1,$2,$3,'wa_case.result',$4,$5)",
          [d.uuid(),cfg.orgId,followPurpose,next.out,JSON.stringify({status:final,ref:r.ref})]);
        return final;
      });
      if(!['submitted','sent','delivered','read'].includes(status)||++sent>=2)break;
    }
  }
  return {run,guard,poll,caseGuard,verifyOutgoingCase};
}
