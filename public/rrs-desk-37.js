/* RRS • navigation for variable-height records. The form nodes stay mounted. */
(function () {
  'use strict';
  if (window.__rrsDeskActive) return;
  window.__rrsDeskActive = true;
  const find = (host, selector) => host.querySelector(selector);
  const all = (host, selector) => Array.from(host.querySelectorAll(selector));
  const visible = el => !!el && el.clientHeight > 0 && el.getClientRects().length > 0;
  const put = (node, value) => { if (node.textContent !== value) node.textContent = value; };
  function create(tag, cls, label) {
    const node=document.createElement(tag);
    node.className=cls;
    if (label) put(node,label);
    if(tag==='button') node.type='button';
    return node;
  }
  let english=false;
  const t=(th,en)=>english?en:th;
  let frame=0, workspace=null, screen=null, route='', railPage=null;
  const refresh=()=>{ if (!frame) frame=requestAnimationFrame(sync); };
  const geometry=new ResizeObserver(refresh);
  const measured=new Set();
  function observe(nodes){
    const next=new Set(nodes);
    measured.forEach(node=>{ if(!next.has(node)){ geometry.unobserve(node); measured.delete(node); } });
    next.forEach(node=>{ if(!measured.has(node)){ geometry.observe(node); measured.add(node); } });
  }
  function updates(){
    if(find(document,'.rrs-staff-desk')) {
      window.dispatchEvent(new Event('rrs:updates'));
      return;
    }
    const existing=find(document,'dialog.crm-release-notes');
    if(existing) { revise(existing); if(!existing.open)existing.showModal(); return; }
    const modal=create('dialog','rrs-log-dialog');
    modal.setAttribute('aria-labelledby','rrs-log-heading');
    const title=create('h2','',t('บันทึกการอัปเดต','Release notes')); title.id='rrs-log-heading';
    const close=create('button','rrs-desk-switch',t('ปิด','Close'));
    const list=create('ul','');
    changes().forEach(text=>list.append(create('li','',text)));
    modal.append(create('small','',t('v37 · 14 ธันวาคม 2569','v37 · 14 December 2026')),title,list,close);
    document.body.append(modal);close.onclick=()=>modal.close();
    modal.addEventListener('close',()=>{modal.remove();log.focus({preventScroll:true});},{once:true});
    modal.showModal();
  }
  const changes=()=>[
    t('จัดช่องค้นหา เวลาอัปเดต และปุ่มให้แยกกัน','Search, refresh time and actions have separate space.'),
    t('ปรับการ์ดให้เท่ากัน เลื่อนดูรายชื่อแยกตามขั้นตอนขาย','Aligned cards and independent pages for each sales stage.')
  ];
  function revise(dialog){
    if(!dialog) return;
    const date=find(dialog,'time'), version=find(dialog,'.crm-release-date');
    if(date){date.dateTime='2026-12-14';put(date,t('14 ธันวาคม 2569','14 December 2026'));}
    if(version) for(const n of version.childNodes) if(n.nodeType===3 && /3[56]/.test(n.data))n.data=n.data.replace(/3[56]/,'37');
    const lines=changes();
    all(dialog,'li').forEach((li,i)=>{if(lines[i]) put(li,lines[i]);});
  }
  // Only fold static captions. Never match customer messages, notices, or form content.
  function captions(main){
    const selectors=[
      '.rrs-page-heading>div>p','.dom-heading>div>p','.rrs-feature-heading>div>p',
      '.rrs-feature-heading>div>div>p','.page-heading>div>p','.sales-heading>div>p',
      '.flow-heading>div>p','.sales-page-heading>div>p','.widget-section-heading p',
      '.section-heading>div>p','.rrs-feature-heading .muted','.sc-page-header>div>p'
    ];
    all(main,selectors.join(',')).forEach(note=>{
      if(note.closest('[role="alert"],[role="status"],[role="dialog"],form,.rrs-error,.desk-message-history') ||
         note.childElementCount || note.matches('[role],.error,.warning,.notice,[data-rrs-brief]') ||
         note.textContent.trim().length<44 ||
         /⚠|ข้อผิดพลาด|ออฟไลน์|ไม่ได้|ห้าม|รหัสผ่าน|คำเตือน|ไม่สำเร็จ|สิทธิ์|ก่อนส่ง|ค่าใช้จ่าย|อนุมัติ|failed|warning|permission/i.test(note.textContent))return;
      const btn=create('button','rrs-help-toggle',t('วิธีใช้','Help'));
      note.before(btn);note.dataset.rrsBrief='closed';btn.setAttribute('aria-expanded','false');
      btn.onclick=()=>{
        let open=note.dataset.rrsBrief==='closed';
        note.dataset.rrsBrief=open?'open':'closed';
        btn.setAttribute('aria-expanded',String(open));
        put(btn,open?t('ย่อ','Less'):t('วิธีใช้','Help'));refresh();
      };
    });
    all(main,'.rrs-help-toggle').forEach(b=>{if(!b.nextElementSibling?.hasAttribute('data-rrs-brief'))b.remove();});
  }
  function rail(){
    const menu=find(document,'.rrs-workspace .app-rail nav');
    if(!menu)return;
    const groups=all(menu,'.rail-group');
    const selected=find(menu,'.rail-item[aria-current=page],.rail-item.active');
    function set(group){
      for (const item of groups){
        item.dataset.folded=String(item!==group);
        find(item,'.rail-group-label')?.setAttribute('aria-expanded',String(item===group));
      }
    }
    if(railPage!==selected||groups.some(g=>!g.dataset.folded)){
      railPage=selected;set(selected?.closest('.rail-group')||groups[0]);
    }
    for(const group of groups){
      const label=find(group,'.rail-group-label');if(!label||label.dataset.deskToggle)continue;
      label.dataset.deskToggle='true';label.setAttribute('role','button');label.tabIndex=0;
      label.onclick=()=>set(group.dataset.folded==='true'?group:null);
      label.onkeydown=ev=>{if(ev.key==='Enter'||ev.key===' '){ev.preventDefault();label.click();}};
    }
  }
  // Edge-aligned page breaks. Tall indivisible records overlap by one text line.
  function boundaries(host){
    const height=host.clientHeight, last=host.scrollHeight-height;
    if(height<54||last<=3)return [0];
    const origin=host.getBoundingClientRect().top-host.scrollTop;
    const sticky=host.matches('.kanban-column')?(find(host,'.kanban-heading')?.offsetHeight||0):0;
    const marks=[];
    const collect=(node,depth)=>{
      if(depth>7||marks.length>3000)return;
      for(const child of node.children){
        if(!child.offsetHeight || child.matches('dialog,[role=dialog],.crm-room-dock,.crm-dock-bubble,.rrs-desk-bar,.desk-page-mini,script,style,svg')) continue;
        if(['fixed','sticky'].includes(getComputedStyle(child).position))continue;
        const rect=child.getBoundingClientRect(), y=Math.round(rect.top-origin);
        if(y<0 || y>host.scrollHeight+2)continue;
        if(child.offsetHeight>=22 && y>8)marks.push(y-6-sticky);
        if(rect.height>height*.43 && child.childElementCount>0 && child.scrollHeight<=child.clientHeight+8)collect(child,depth+1);
      }
    };
    collect(host,0);marks.sort((a,b)=>a-b);
    const starts=[0];
    let pos=0, index=0;
    while(pos<last-2 && starts.length<2000){
      let nearest=0;
      while(index<marks.length&&marks[index]<=pos+height-9-sticky)nearest=marks[index++];
      const next=nearest>pos+height*.52?nearest:pos+Math.max(42,height-32-sticky);
      pos=Math.min(last,next);
      starts.push(pos);
    }
    return starts;
  }
  const bar=create('div','rrs-desk-bar'), log=create('button','rrs-log-open');
  const pager=create('div','rrs-desk-pager'), prev=create('button',''), next=create('button','');
  const pages=create('select',''), area=create('select',''), status=create('span','');
  let panels=[],active=null,offsets=[0];
  bar.setAttribute('role','navigation'); pager.append(area,prev,pages,status,next); bar.append(log,pager);
  status.setAttribute('aria-live','polite');log.onclick=updates;
  const pageIndex=()=>offsets.reduce((n,p,i)=>!active||p>active.scrollTop+2?n:i,0);
  function move(i){
    if(!active)return;
    active.scrollTop=offsets[Math.max(0,Math.min(i,offsets.length-1))];paint();
  }
  prev.onclick=()=>move(active&&active.scrollTop>offsets[pageIndex()]+3?pageIndex():pageIndex()-1);
  next.onclick=()=>move(pageIndex()+1);
  pages.onchange=()=>move(Number(pages.value));
  area.onchange=()=>{active=panels[Number(area.value)];if(active?.matches('.kanban-column'))active.scrollIntoView({block:'nearest',inline:'nearest'});renderPager();};
  function options(select,labels){
    const key=JSON.stringify(labels);
    if(select.dataset.choices===key)return;
    select.dataset.choices=key;
    select.replaceChildren(...labels.map((label,i)=>new Option(label,String(i))));
  }
  function paint(){
    if(!active)return;
    const i=pageIndex();prev.disabled=active.scrollTop<=2;
    next.disabled=active.scrollTop+active.clientHeight>=active.scrollHeight-3;
    pages.value=String(i);put(status,'/ '+offsets.length);
  }
  function renderPager(){
    pager.hidden=!active;
    if(!active)return;
    offsets=boundaries(active);
    area.hidden=panels.length<2;
    const labels=panels.map((node,i)=>{
      if(node===screen)return t('หน้า','Page');
      if(node.matches('.kanban-column'))return find(node,'.kanban-heading strong')?.textContent||t('ขั้นตอนขาย','Stage');
      if(node.matches('.desk-conversations,.dom-thread-list'))return t('รายชื่อ','Chats');
      if(node.matches('.rrs-inbox-info,.dom-chat-sidebar,.desk-profile-pane'))return t('ข้อมูล','Info');
      if(node.matches('.rrs-composer,.dom-composer'))return t('ตอบ','Reply');
      if(node.matches('.conn-card'))return find(node,'.conn-title h2, h2')?.textContent.trim().slice(0,18)||String(i+1);
      return t('ส่วนที่ ','Panel ')+(i+1);
    });
    options(area,labels);area.value=String(panels.indexOf(active));
    options(pages,offsets.map((_,i)=>t('หน้า ','Page ')+(i+1)));paint();
  }
  document.addEventListener('scroll',ev=>{
    if(!panels.includes(ev.target))return;
    if(ev.target!==active){active=ev.target;renderPager();}else paint();
  },true);
  function customer(){
    const client=find(document,'.customer-page');
    if(!client||client.hasAttribute('data-rrs-chat')||!find(client,'.customer-layout')) return;
    const controls=create('div','desk-switch');
    controls.setAttribute('role','group');
    controls.setAttribute('aria-label',t('ติดต่อ RRS','Contact RRS'));
    const chat=create('button','',t('แชท','Chat')),forms=create('button','',t('ติดต่อและนัดหมาย','Contact & appointments'));
    function show(value){
      client.dataset.rrsChat=value;
      chat.setAttribute('aria-pressed',String(value==='chat'));
      forms.setAttribute('aria-pressed',String(value==='forms'));
    }
    chat.onclick=()=>show('chat');forms.onclick=()=>show('forms');
    controls.append(chat,forms);
    find(client,'.customer-layout').before(controls);
    show('chat');
  }
  function sync(){
    frame=0;
    customer();
    const main=find(document,'.rrs-staff-desk .rrs-main,.rrs-staff-desk .dom-main,.workspace.rrs-workspace #workspace-main')||find(document,'#operator-content');
    if(!main){bar.remove();observe([]);workspace=null;screen=null;return;}
    screen=main;
    const shell=main.parentElement;
    const current=location.pathname+'|'+(location.hash||'')+'|'+main.className+'|'+(main.closest('.rrs-staff-desk')?.className||'');
    if(shell!==workspace||current!==route){
      if(workspace===shell&&!location.hash.startsWith('#inbound-'))main.scrollTop=0;
      workspace=shell;route=current;active=null;
    }
    if(bar.parentNode!==shell)shell.append(bar);
    english=document.documentElement.lang.toLowerCase().startsWith('en')||!!find(document,'.workspace-menu[aria-label="Office menu"],.app-rail nav[aria-label="Main menu"]');
    put(log,t('บันทึกอัปเดต','Update log')); put(prev,t('ก่อน','Prev'));put(next,t('ถัดไป','Next'));
    bar.setAttribute('aria-label',t('เปลี่ยนหน้าพื้นที่ทำงาน','Workspace navigation'));
    pages.setAttribute('aria-label',t('เลือกหน้า','Select page'));area.setAttribute('aria-label',t('เลือกส่วน','Select panel'));
    revise(find(document,'dialog.crm-release-notes'));
    rail();captions(main);
    const targets=[main,...all(main,'.kanban-column,.desk-section,.conn-grid>.conn-card,.desk-pairs>.conn-card,.desk-conversations,.dom-thread-list,.rrs-inbox-info,.dom-chat-sidebar,.desk-profile-pane,.dom-composer,.rrs-composer,.rrs-view-content,.table-wrap,.rrs-table-wrap,.task-list,.rrs-panel-grid>.card,.rrs-workspace-section>.card')];
    panels=targets.filter(el=>visible(el)&&el.clientHeight>=54&&el.scrollHeight-el.clientHeight>3&&
      !el.closest('.crm-room-dock,[hidden],.is-expanded,[role=dialog]')&&/^(auto|scroll)$/.test(getComputedStyle(el).overflowY));
    observe([main,...targets.filter(visible),...Array.from(main.children).filter(visible)]);
    if(!panels.includes(active))active=panels[0]||null;
    renderPager();
  }
  new MutationObserver(records=>{
    if(records.some(r=>!bar.contains(r.target)&&!r.target.closest?.('.desk-page-mini')))refresh();
  }).observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['hidden','open','aria-current','aria-pressed','class','data-pane','data-service','data-rrs-chat']});
  window.addEventListener('resize',refresh);
  window.addEventListener('hashchange',refresh);
  window.addEventListener('popstate',refresh);
  document.addEventListener('click',refresh,true);
  document.fonts?.ready.then(refresh);
  refresh();
})();