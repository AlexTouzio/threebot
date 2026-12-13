import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildOnce, entryChunk } from './support.mts';
import { createTranslator } from '../../shared/i18n/format.mts';
import es from '../../shared/i18n/locales/es.mts';
const modules = ['botMessages','transcript','remarkBotLinks','navigation'].map(name=>fileURLToPath(new URL(`../src/lib/${name}.ts`,import.meta.url)));
const bundle=await buildOnce({configFile:false,logLevel:'silent',plugins:[{name:'messages-test',resolveId:id=>id.endsWith('virtual:messages-test')?'\0messages-test':undefined,load:id=>id==='\0messages-test'?modules.map(path=>`export * from ${JSON.stringify(path)};`).join('\n'):undefined}],build:{ssr:'virtual:messages-test',write:false},ssr:{noExternal:true}});
const entry=entryChunk(bundle);assert.ok(entry);
const {shortToolName,botDelivery,botExchange,observedPeerStreak,parseThreadLink,buildEntries,describeActivity,withBackground,sameActivity,remarkBotLinks,navigationFor,navigationUrl,readNavigation,restoreNavigation}=await import(`data:text/javascript;base64,${Buffer.from(entry.code).toString('base64')}`);
const at='2026-10-30T01:00:00Z';
const bot={slug:'alpha',name:'Alpha',mainThreadId:'a',color:'teal',shape:'blob',workspaceRoot:'/alpha'};
const other={...bot,slug:'beta',name:'Beta',mainThreadId:'b'};
const third={...bot,slug:'gamma',name:'Gamma',mainThreadId:'c'};
const bots={alpha:bot,beta:other,gamma:third};
const ctx={bot,botsByThread:new Map(Object.values(bots).map(b=>[b.mainThreadId,b])),tasks:[],requests:{}};
function item(fields){return {id:'item',type:'dynamic_tool',threadId:'a',runId:'run',ordinal:1,startedAt:at,completedAt:at,updatedAt:at,title:null,status:'completed',...fields};}
function sent(fields={}){return item({toolName:'t3-code.t3_thread_send',input:{threadId:'b',message:'From Alpha: Hello Beta'},output:{threadId:'b',messageId:'message-1'},...fields});}

test('normalises the tool namespaces actually stored by T3',()=>{
 for(const name of ['t3-code.t3_thread_send','mcp__t3_code__t3_thread_send','mcp__t3-code__t3_thread_send','t3_thread_send'])assert.equal(shortToolName(name),'t3_thread_send');
});
test('send event requires a successful result for the exact recipient',()=>{
 assert.equal(botDelivery(sent()).recipientThreadId,'b');
 for(const output of [undefined,{isError:true},{_tag:'OrchestratorMcpFailure',message:'no'},{threadId:'wrong'},{error:'failed'}])assert.equal(botDelivery(sent({output})),null);
 assert.equal(botDelivery(sent({status:'running'})),null);
 assert.equal(botDelivery(sent({output:{content:[{type:'text',text:JSON.stringify({threadId:'b',messageId:'message-1'})}]}})).id,'message-1');
});
test('consecutive peer messages group only with the same peer',()=>{
 const items=[sent(),sent({id:'item-2',ordinal:2,input:{threadId:'c',message:'Hi Gamma'},output:{threadId:'c',messageId:'message-2'}}),sent({id:'item-3',ordinal:3})];
 const events=buildEntries(items,ctx).filter(e=>e.kind==='bot-event');
 assert.deepEqual(events.map(e=>[e.bots[0].name,e.count]),[['Beta',1],['Gamma',1],['Beta',1]]);
 const repeated=buildEntries([sent(),sent({id:'two',ordinal:2,output:{threadId:'b',messageId:'two'}}),item({id:'human',type:'user_message',text:'Hello',ordinal:3}),sent({id:'three',ordinal:4,output:{threadId:'b',messageId:'three'}})],ctx);
 assert.deepEqual(repeated.filter(e=>e.kind==='bot-event').map(e=>e.count),[2,1]);
 assert.equal(repeated.filter(e=>e.kind==='user').length,1);
});
test('incoming Bot messages are exchange events, not user bubbles',()=>{
 const incoming=item({type:'user_message',id:'incoming',threadId:'a',senderThreadId:'b',messageId:'peer-1',text:'From Beta: Ready',createdBy:'agent'});
 const entries=buildEntries([incoming],ctx);
 assert.equal(entries.filter(e=>e.kind==='user'||e.kind==='peer').length,0);
 assert.equal(entries.find(e=>e.kind==='bot-event').bots[0].slug,'beta');
 assert.equal(botExchange([incoming],'a','b')[0].text,'Ready');
});
test('ordinary user text beginning From is never attributed to a Bot',()=>{
 const text='From Beta: this is text the user wrote';
 assert.equal(buildEntries([item({type:'user_message',text,createdBy:'user'})],ctx).find(e=>e.kind==='user').text,text);
});
test('an answered choice stays in its question card without a duplicate sent bubble',()=>{
 const question=item({id:'question',type:'user_input_request',requestId:'choice-request',ordinal:2,
  questions:[{id:'choice',question:'Which sample?',options:[{label:'First sample',value:'first-id'}]}],
  questionAnswer:{requestId:'choice-request',answers:{choice:'first-id'},attachmentsByQuestionId:{}}});
 const answer=item({id:'answer-message',type:'user_message',ordinal:1,messageId:'async-answer:choice-request',text:'First sample',createdBy:'user'});
 const typed=item({id:'typed-message',type:'user_message',ordinal:3,messageId:'typed',text:'First sample',createdBy:'user'});
 for(const records of [[answer,question,typed],[question,answer,typed]]){
  const entries=buildEntries(records,ctx);
  assert.equal(entries.filter(e=>e.kind==='question').length,1);
  assert.deepEqual(entries.filter(e=>e.kind==='user').map(e=>e.id),['typed-message']);
  assert.deepEqual(entries.find(e=>e.kind==='question').item.questionAnswer.answers,{choice:'first-id'});
 }
});
test('unmatched async answers and ordinary text are preserved',()=>{
 const orphan=item({id:'orphan',type:'user_message',messageId:'async-answer:missing-request',text:'Keep this answer',createdBy:'user'});
 const pending=item({id:'pending',type:'user_input_request',requestId:'missing-request',status:'waiting'});
 const unrelated=item({id:'other-question',type:'user_input_request',questionAnswer:{requestId:'other-request',answers:{choice:'Keep this answer'}}});
 assert.deepEqual(buildEntries([orphan,pending,unrelated],ctx).filter(e=>e.kind==='user').map(e=>e.text),['Keep this answer']);
});
test('a question still waiting for an answer stays at the end, below what the Bot posted after asking',()=>{
 const asked=item({id:'asked',type:'user_input_request',requestId:'open-request',status:'waiting',ordinal:1,questions:[{id:'q',question:'Use these amounts?'}]});
 const answeredQ=item({id:'answered',type:'user_input_request',requestId:'done-request',status:'completed',ordinal:2,questions:[{id:'q',question:'Earlier?'}]});
 const after=item({id:'after',type:'assistant_message',text:'Here is the report',ordinal:3});
 const requests={'open-request':{id:'open-request',kind:'user-input',status:'pending'},'done-request':{id:'done-request',kind:'user-input',status:'resolved'}};
 assert.deepEqual(buildEntries([asked,answeredQ,after],{...ctx,requests}).filter(e=>e.kind!=='date').map(e=>e.id),['answered','after','asked']);
});
test('activity after an app notice stays in the chat language and prefers live work in this run',()=>{
 const t=createTranslator('es',es);
 const notice=item({type:'system_notice',status:'completed',ordinal:8});
 const app=item({toolName:'mcp__executor__execute',status:'running',ordinal:6});
 const stale=item({type:'web_search',status:'running',ordinal:5});
 const otherRun=item({runId:'other',type:'reasoning',status:'running',ordinal:9});
 // One truthful label, never a rotating list of filler phrases.
 assert.equal(t(describeActivity({items:[notice,otherRun],run:run()}).key),'Pensando');
 assert.equal(t(describeActivity({items:[notice,stale,otherRun,app],run:run()}).key),'Usando una aplicación conectada');
 assert.equal(t(describeActivity({items:[notice,stale],run:run()}).key),'Buscando en la web');
});
test('Executor activity keeps its connected-app identity across runtime namespaces',()=>{
 for(const toolName of ['mcp__executor__execute','mcp__executor__search','executor.call','executor.describe']){
  assert.equal(describeActivity({items:[item({toolName,status:'running'})],run:run()}).key,'chat.activity.app');
 }
 assert.equal(describeActivity({items:[item({toolName:'web_search',status:'running'})],run:run()}).key,'chat.activity.web');
 assert.equal(describeActivity({items:[item({toolName:'preview_snapshot',status:'running'})],run:run()}).key,'chat.activity.computer');
 assert.equal(describeActivity({items:[item({toolName:'some_new_tool',status:'running'})],run:run()}).key,'chat.activity.tool');
});
const run=(fields={})=>({id:'run',ordinal:1,status:'running',requestedAt:at,startedAt:at,completedAt:null,modelSelection:{instanceId:'i',model:'m'},...fields});
test('the activity line names the live step and folds repeated steps for details',()=>{
 const items=[
  item({id:'think',type:'reasoning',status:'completed',ordinal:1}),
  item({id:'c1',type:'command_execution',title:'npm test --secret-flag',status:'completed',ordinal:2}),
  item({id:'c2',type:'command_execution',title:'npm test --secret-flag',status:'completed',ordinal:3}),
  item({id:'f1',type:'file_change',fileName:'/alpha/src/app.tsx',status:'completed',ordinal:4}),
  item({id:'w1',type:'web_search',status:'running',ordinal:5}),
  item({id:'other',runId:'older',type:'file_change',fileName:'/alpha/x.md',status:'running',ordinal:6}),
 ];
 const quiet=describeActivity({items,run:run()});
 assert.equal(quiet.phase,'working');
 assert.equal(quiet.key,'chat.activity.web');
 assert.equal(quiet.startedAt,at);
 // Finished thinking is not a step; two identical commands fold into one row; the older run is not here.
 assert.deepEqual(quiet.steps.map(s=>[s.key,s.state,s.count,s.detail]),[
  ['chat.activity.commands','done',2,null],
  ['chat.activity.code','done',1,'app.tsx'],
  ['chat.activity.web','running',1,null],
 ]);
 // Tool titles show in details only when tool activity is on; the collapsed label is a key either way.
 const verbose=describeActivity({items,run:run(),toolDetails:true});
 assert.equal(verbose.steps[0].detail,'npm test --secret-flag');
 assert.equal(verbose.key,'chat.activity.web');
 assert.equal(describeActivity({items:[],run:run()}).key,'chat.activity.thinking');
 assert.equal(describeActivity({items:[item({type:'assistant_message',status:'inProgress'})],run:run()}).key,'chat.activity.writing');
});
test('run transitions, the user, the connection and helpers each say what is true',()=>{
 const helper=item({id:'h',type:'subagent',subagentId:'agent-1',title:'Check the logs',progress:'Reading   build output',status:'running',runId:'older'});
 assert.equal(describeActivity({items:[],run:null}),null,'an idle chat says nothing');
 assert.equal(describeActivity({items:[],run:run({status:'preparing'})}).key,'chat.streaming.preparing');
 assert.equal(describeActivity({items:[],run:run({status:'starting'})}).phase,'preparing');
 assert.equal(describeActivity({items:[],run:run({status:'waiting'})}).key,'chat.activity.paused');
 assert.equal(describeActivity({items:[helper],run:run({status:'waiting'})}).key,'chat.activity.helper');
 const waiting=describeActivity({items:[],run:run(),pendingRequest:true});
 assert.deepEqual([waiting.phase,waiting.key],['waiting-user','chat.status.waiting']);
 // A saved copy or a lost connection never claims the run is moving, nor names its helpers.
 const offline=describeActivity({items:[helper],run:run(),offline:true});
 assert.deepEqual([offline.phase,offline.key,offline.helpers.length],['offline','chat.activity.offline',0]);
 assert.equal(describeActivity({items:[],run:run(),stale:true}).phase,'catching-up');
 assert.equal(describeActivity({items:[],run:null,stale:true}),null);
 // Helpers outlive the run that started them.
 const after=describeActivity({items:[helper,{...helper,id:'h-record'}],run:null});
 assert.deepEqual([after.phase,after.key],['background','chat.activity.background']);
 assert.deepEqual(after.helpers,[{id:'agent-1',title:'Check the logs',progress:'Reading build output'}]);
});
test('background work comes only from the runtime and only adds to a live line',()=>{
 assert.equal(withBackground(null,false),null);
 assert.equal(withBackground(null,true).phase,'background');
 const working=describeActivity({items:[],run:run()});
 assert.equal(withBackground(working,true).background,true);
 assert.equal(withBackground(working,false),working);
 const offline=describeActivity({items:[],run:run(),offline:true});
 assert.equal(withBackground(offline,true).background,false);
 assert.ok(sameActivity(describeActivity({items:[],run:run()}),describeActivity({items:[],run:run()})));
 assert.ok(!sameActivity(working,withBackground(working,true)));
});
test('exchange includes actual messages in both directions and excludes summaries and duplicates',()=>{
 const outgoing=sent();
 const received=item({id:'receive',threadId:'b',type:'user_message',senderThreadId:'a',messageId:'message-1',text:'From Alpha: Hello Beta'});
 const reply=item({id:'reply',threadId:'a',type:'user_message',senderThreadId:'b',messageId:'message-2',text:'From Beta: All good',updatedAt:'2026-10-30T01:01:00Z',startedAt:'2026-10-30T01:01:00Z'});
 const summary=item({id:'summary',type:'assistant_message',text:'I sent a message to Beta'});
 const unrelated=item({id:'other',type:'user_message',threadId:'a',senderThreadId:'c',text:'Hi from Gamma'});
 const entries=botExchange([outgoing,received,reply,summary,unrelated],'a','b');
 assert.deepEqual(entries.map(e=>e.text),['Hello Beta','All good']);
 assert.deepEqual(entries.map(e=>e.senderThreadId),['a','b']);
});
test('observed peer streak stops at human messages and deduplicates deliveries',()=>{
 const messages=Array.from({length:8},(_,n)=>sent({id:`send-${n}`,ordinal:n,output:{threadId:'b',messageId:`m-${n}`}}));
 assert.equal(observedPeerStreak(messages,'a','b'),8);
 const human=item({id:'human',type:'user_message',ordinal:8,text:'Hello',createdBy:'user'});
 assert.equal(observedPeerStreak([...messages,human],'a','b'),0);
 assert.equal(observedPeerStreak([...messages,messages[7]],'a','b'),8);
 // A Bot's own summary after each send doesn't break the chain.
 const summarized=messages.flatMap((m,n)=>[m,item({id:`summary-${n}`,type:'assistant_message',ordinal:n,text:'Sent.',startedAt:at})]);
 assert.equal(observedPeerStreak(summarized,'a','b'),8);
});
test('peer rows merge across hidden tool calls between them',()=>{
 const items=[sent(),item({id:'tool',ordinal:2,toolName:'search',input:{},output:'x'}),sent({id:'two',ordinal:3,output:{threadId:'b',messageId:'two'}})];
 assert.deepEqual(buildEntries(items,ctx).filter(e=>e.kind==='bot-event').map(e=>e.count),[2]);
});
test('thread references preserve environment and colon-containing IDs',()=>{
 assert.deepEqual(parseThreadLink('t3-thread://v2/mac/mcp:launch:child'),{environmentId:'mac',threadId:'mcp:launch:child'});
 assert.deepEqual(parseThreadLink('t3-thread://v1/root'),{environmentId:null,threadId:'root'});
 assert.equal(parseThreadLink('https://example.com'),null);assert.equal(parseThreadLink('t3-thread://v2/%broken/thread'),null);
 // T3 writes ids into links as they are; a delegated task's id already holds %3A and must not be decoded again.
 const delegated='thread:delegated-task:command%3Amcp%3A0f07eb9d%3Adelegate-task%3A5d71cd8e';
 assert.deepEqual(parseThreadLink(`t3-thread://v2/91701ca3-c702-41c4-a0f9-c032387b509b/${delegated}`),{environmentId:'91701ca3-c702-41c4-a0f9-c032387b509b',threadId:delegated});
 assert.deepEqual(parseThreadLink(`t3-thread://v1/${delegated}`),{environmentId:null,threadId:delegated});
});
test('rich reference transformation preserves code, links, surrounding text and email addresses',()=>{
 const tree={type:'root',children:[{type:'paragraph',children:[{type:'text',value:'Sent to t3-thread://v2/nas/b. Ask @Beta and mail me@Beta.test'},{type:'inlineCode',value:'@Beta'},{type:'link',url:'https://example.com',children:[{type:'text',value:'@Beta'}]}]}]};
 remarkBotLinks({bots:[{slug:'beta',name:'Beta'}]})(tree);
 const nodes=tree.children[0].children;
 assert.deepEqual(nodes.filter(n=>n.type==='link').map(n=>n.url),['t3-thread://v2/nas/b','bot:beta','https://example.com']);
 assert.ok(nodes.some(n=>n.type==='text'&&n.value.includes('me@Beta.test')));
 assert.equal(nodes.find(n=>n.type==='inlineCode').value,'@Beta');
});
test('phone back/forward restores the exact child, exchange and overlay',()=>{
 const base={selected:'alpha',selectedThreadId:'child',exchangeBotSlug:null,detailsOpen:false,dialog:null};
 const chat=navigationFor(base,true);assert.equal(navigationUrl(chat,'/'), '/?bot=alpha&thread=child');
 const exchange=navigationFor({...base,exchangeBotSlug:'beta'},true);assert.equal(exchange.view,'exchange');
 assert.equal(restoreNavigation(readNavigation(exchange),bots).exchangeBotSlug,'beta');
 const settings=navigationFor({...base,dialog:'settings'},true);assert.equal(settings.view,'overlay');
 const restored=restoreNavigation(readNavigation(settings),bots);assert.equal(restored.dialog,'settings');assert.equal(restored.detailsOpen,false);assert.equal(restored.selectedThreadId,'child');
 // A "new room" dialog is transient: it has no id and restoring it reopened a blank form on top of
 // the room that had just been created. An edit dialog (with an id) is still restored.
 const newRoom=restoreNavigation(readNavigation({view:'overlay',slug:'alpha',threadId:null,details:false,dialog:{kind:'room'}}),bots);
 assert.equal(newRoom.dialog,null);
 const editRoom=restoreNavigation(readNavigation({view:'overlay',slug:'alpha',threadId:null,details:false,dialog:{kind:'room',id:'abc12345'}}),bots);
 assert.deepEqual(editRoom.dialog,{kind:'room',id:'abc12345'});
 assert.equal(readNavigation({view:'chat',slug:null,threadId:'child'}),null);
 assert.equal(readNavigation({view:'overlay',slug:'alpha',threadId:null,details:false,dialog:{kind:'evil'}}),null);
});

test('phone history restores main-Bot picker intent and rejects malformed candidates',()=>{
 const base={selected:'alpha',selectedThreadId:null,exchangeBotSlug:null,detailsOpen:false};
 for(const intent of [{kind:'replace'},{kind:'hide',slug:'alpha'},{kind:'delete',slug:'alpha'}]){
  const dialog={kind:'main-bot',intent,initialSlug:'beta'};
  const route=navigationFor({...base,dialog},true);
  const saved=readNavigation(JSON.parse(JSON.stringify(route)));
  assert.ok(saved);assert.deepEqual(restoreNavigation(saved,bots).dialog,dialog);
 }
 for(const dialog of [{kind:'main-bot'},{kind:'main-bot',intent:{kind:'hide'}},{kind:'main-bot',intent:{kind:'evil'}},{kind:'main-bot',intent:{kind:'replace'},initialSlug:12}]){
  assert.equal(readNavigation({view:'overlay',slug:'alpha',threadId:null,details:false,dialog}),null);
 }
});
test('a fresh session shows a New session divider above the message or routine run that began it',()=>{
 const tasks=[{id:'task',title:'Morning brief'}];
 const entries=buildEntries([item({id:'old',type:'user_message',text:'Earlier',createdBy:'user'}),item({id:'clear',ordinal:2,type:'user_message',text:'Start over',createdBy:'user',freshContext:true}),item({id:'run',ordinal:3,type:'user_message',text:'Brief me',createdBy:'user',scheduledTaskId:'task',freshContext:true})],{...ctx,tasks});
 const shape=entries.filter(e=>e.kind!=='date').map(e=>e.kind==='model-switch'?e.text:e.kind==='event'?e.strong:e.text);
 assert.deepEqual(shape,['Earlier','New session','Start over','New session','Morning brief']);
});

test('phone history can restore Work independently of the selected Bot', () => {
 const route=navigationFor({page:'work',selected:'alpha',selectedThreadId:'child',exchangeBotSlug:null,detailsOpen:false,dialog:null},true);
 assert.equal(navigationUrl(route,'/'),'/?page=work');
 assert.deepEqual(readNavigation(route),{view:'work'});
 assert.equal(restoreNavigation(route,bots).page,'work');
});


test('file-backed page revisions share the first card identity, while inline pages remain distinct', () => {
 const page = (id, ordinal, path, attachmentId) => item({ id, ordinal, toolName: 'html_render', input: path ? { path } : { html: '<p>inline</p>' }, output: { htmlRender: { attachmentId, title: 'Same title', height: 480 } } });
 const entries = buildEntries([page('first', 1, '/report.html', 'v1'), page('inline', 2, null, 'i1'), page('other', 3, '/other.html', 'o1'), page('second', 4, '/report.html', 'v2')], ctx).filter(e => e.kind === 'page');
 assert.deepEqual(entries.map(e => [e.id, e.attachmentId]), [['first', 'v2'], ['inline', 'i1'], ['other', 'o1']]);
});

test('a later render of the same page file still hides that run\'s Library copy', () => {
 const page = (id, ordinal, runId, attachmentId) => item({ id, ordinal, runId, toolName: 'html_render', input: { path: '/report.html' }, output: { htmlRender: { attachmentId, title: 'Report', height: 480 } } });
 const saved = (id, ordinal, runId) => item({ id, ordinal, runId, type: 'file_change', fileName: `${bot.workspaceRoot}/library/report.html` });
 const entries = buildEntries([page('first', 1, 'run-1', 'v1'), saved('copy-1', 2, 'run-1'), page('second', 3, 'run-2', 'v2'), saved('copy-2', 4, 'run-2')], ctx);
 assert.deepEqual(entries.filter(e => e.kind === 'page' || e.kind === 'file').map(e => e.id), ['first']);
});
