import { ApiError } from '@/lib/errors';
import { rateLimit } from '@/lib/auth';
import { ingestSocialWebhook, readSocialBody, readSocialConfig, socialProvider, socialVerificationChallenge } from '@/lib/social-channels';
import {ingestRegisteredWebhook,registeredVerificationChallenge,socialAccountRuntimeEnabled} from '@/lib/social-account-runtime';

export const dynamic = 'force-dynamic';
const headers = {'Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow'};
type Context = {params: Promise<{provider:string}>};
function failure(error: unknown) {
  return Response.json({error:error instanceof ApiError ? error.message : 'Webhook processing unavailable'}, {status:error instanceof ApiError ? error.status : 503,headers});
}
export async function GET(request: Request,context: Context) {
  try {const provider=socialProvider((await context.params).provider);await rateLimit('social-verification:'+provider,120,60);return new Response(socialAccountRuntimeEnabled()?registeredVerificationChallenge(request,provider):socialVerificationChallenge(request,readSocialConfig(provider)),{headers:{...headers,'Content-Type':'text/plain; charset=utf-8'}});}
  catch(error) {return failure(error);}
}
export async function POST(request: Request,context: Context) {
  try {
    if(new URL(request.url).protocol !== 'https:') throw new ApiError(400,'HTTPS required');
    const provider=socialProvider((await context.params).provider);
    await rateLimit('social-webhook:'+provider,provider === 'whatsapp' ? 600 : 300,60);
    const worker=process.env.RRS_WORKERS==='true'&&(process.env.FLOWS_ENABLED==='true'||provider==='whatsapp'&&!!process.env.RRS_WA_SERVICE_POLICY)?(await import('@opennextjs/cloudflare')).getCloudflareContext().ctx:undefined;
    const raw=await readSocialBody(request),options={defer:worker?(task:Promise<unknown>)=>worker.waitUntil(task):undefined};
    const result=socialAccountRuntimeEnabled()?await ingestRegisteredWebhook(provider,raw,request.headers,options):await ingestSocialWebhook(provider,raw,request.headers,readSocialConfig(provider),options);
    if(provider==='whatsapp'&&process.env.SOCIAL_MEDIA_ARCHIVE_ENABLED==='true'&&process.env.RRS_WORKERS==='true'){
      const {getCloudflareContext}=await import('@opennextjs/cloudflare');
      const {runMediaArchiveJobs}=await import('@/lib/media-archive-queue');
      getCloudflareContext().ctx.waitUntil(runMediaArchiveJobs(process.env.SOCIAL_CHANNELS_ORG_ID||'',1).catch(()=>{console.error('[rrs] inbound_media_archive_deferred');}));
    }
    return Response.json({ok:true,...result},{headers});
  } catch(error) {return failure(error);}
}
