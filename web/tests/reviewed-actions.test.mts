import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, entryChunk } from './support.mts';
const window = domWindow(new Window({ url: 'http://draft.test' }));
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'localStorage', 'location', 'IntersectionObserver', 'requestAnimationFrame', 'cancelAnimationFrame']) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.matchMedia = window.matchMedia.bind(window);
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({ configFile:false, logLevel:'silent', define:{'process.env.NODE_ENV':'"development"'}, plugins:[{ name:'reviewed-actions', resolveId:id=>id.endsWith('virtual:reviewed-actions')?'\0reviewed-actions':undefined, load:id=>id==='\0reviewed-actions'?`
 export * from ${JSON.stringify(src + 'components/MessageReviews.tsx')};
 export { ChatMessageActions } from ${JSON.stringify(src + 'components/ChatMessageActions.tsx')};
 export { useApp } from ${JSON.stringify(src + 'store.ts')};
 export { threadKey } from ${JSON.stringify(src + 'lib/t3.ts')};
 export { createElement, act } from 'react'; export { createRoot } from 'react-dom/client';`:undefined }], ssr:{noExternal:true}, build:{ssr:'virtual:reviewed-actions',write:false, rollupOptions: { output: { codeSplitting: false } } } });
const chunk=entryChunk(bundle); assert.ok(chunk);
const dir=await mkdtemp(join(tmpdir(),'reviewed-actions-')); const file=join(dir,'test.mjs'); await writeFile(file,chunk.code);
const { MessageReviews, ReviewCards, ChatMessageActions, useApp, threadKey, createElement:h, act, createRoot }=await import(pathToFileURL(file).href);
const alpha={slug:'alpha',name:'Alpha',mainThreadId:'a',color:'teal',shape:'blob'};
const beta={...alpha,slug:'beta',name:'Beta',mainThreadId:'b'};

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(dir, { recursive:true });
});

const single = (kind = "sms", state = "draft") => ({
  id: "proposal", itemId: null, revision: 1, source: { threadId:"a", environmentId:"local" },
  content: kind === "sms" ? { kind, to:"+12025550123", text:"Hello & bye" }
    : { kind, subject:"News", to:"a@example.com", cc:"b@example.com", text:"Hello" },
  state, sender: kind === "email" ? "me@example.com" : null, updatedAt:"2026-03-01T10:00:00Z",
});
const dialog = () => document.querySelector('[role=dialog]');
const button = (text: string) => {
  const match = [...(dialog() ?? document).querySelectorAll('button')].find(b => b.textContent.includes(text));
  assert.ok(match, text + " missing from " + document.body.textContent);
  return match;
};
const click = async (text: string) => { const btn = button(text); await act(async () => btn.click()); };
const change = async (target: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target),"value").set;
  await act(async () => {
    setter.call(target, value);
    target.dispatchEvent(new window.Event(target.tagName === "SELECT" ? "change" : "input", { bubbles:true }));
  });
};

async function mount(initial: any[] = [], thread = "a", mode = "ok") {
  let rows = initial;
  const posts = [];
  const paths = [];
  const senders = { email:"me@example.com", sms:null };
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  useApp.setState({ bots:{alpha,beta}, offline:false, dialog:null });
  globalThis.fetch = async (input, init) => {
    const path = String(input);
    assert.ok(path.startsWith("/api/reviewed-actions"), path);
    paths.push(path);
    if (!init.body) return Response.json({ actions:rows, senders }, { status: mode === "unsupported" ? 404 : 200 });
    const data = JSON.parse(String(init.body));
    const op = path.match(/\/(edit|send|decline)\?/)?.[1] ?? "create";
    posts.push({ op, ...data });
    const previous = rows[0];
    const content = data.content ?? previous.content;
    const sender = content.kind === "bot" ? "threebot" : senders[content.kind];
    rows = [{ ...single(), ...previous, sender, content, itemId: data.itemId ?? previous?.itemId ?? null,
      revision: (previous?.revision ?? 0) + 1,
      state: op === "send" ? sender ? "sent" : "external" : op === "decline" ? "declined" : "draft" }];
    return Response.json(rows[0]);
  };
  await act(async () => root.render(h(MessageReviews, { threadId:thread, readOnly:false },
    h(ChatMessageActions, { itemId:"m", threadId:thread, text:"Send this", onReply:()=>{}, side:"bot" },
      h("p", null, "Send this")),
    h(ReviewCards, { itemId:"m" }), h(ReviewCards, { visible:[{ kind:"bot", id:"m" }] })
  )));
  return { host, paths, posts,
    async replace(action) {
      rows = [action];
      await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
    },
    async dispose() { await act(async () => root.unmount()); host.remove(); }
  };
}

test("a message menu opens an editable draft, persists the exact Bot, and only sends on explicit approval", async () => {
  const ui = await mount();
  try {
    await act(async () => ui.host.querySelector("p").dispatchEvent(new window.MouseEvent("contextmenu", { bubbles:true, cancelable:true })));
    await click("Send to");
    assert.equal(dialog().querySelector("textarea").value, "Send this");
    await change(dialog().querySelector("select"), "beta");
    await change(dialog().querySelector("textarea"), "Please check");
    assert.equal(ui.posts.length, 0);
    await click("Save and review");
    assert.deepEqual(ui.posts, [{ op:"create", itemId:"m", content:{ kind:"bot", to:{ slug:"beta", name:"Beta", threadId:"b", environmentId:"local" }, text:"Please check" } }]);
    assert.match(dialog().textContent, /Beta · @beta/);
    const send = button("Send");
    await act(async () => { send.click(); send.click(); });
    assert.deepEqual(ui.posts.slice(1), [{ op:"send", revision:1 }]);
    assert.equal(dialog(),null);
    assert.match(ui.host.textContent, /Sent · Beta/);
  } finally { await ui.dispose(); }
});

test("email shows sender, cc and subject, saves edits and declines without sending", async () => {
  const ui = await mount([single("email")]);
  try {
    await click("Review draft");
    for (const value of ["me@example.com","a@example.com","b@example.com","News","Hello"]) assert.ok(dialog().textContent.includes(value));
    await click("Edit");
    await change(dialog().querySelector("textarea"), "Edited email");
    await click("Save and review");
    assert.equal(ui.posts[0].content.text,"Edited email");
    assert.match(dialog().textContent, /Edited email/);
    await click("Decline");
    assert.deepEqual(ui.posts.map(p => p.op),["edit","decline"]);
    assert.equal(ui.posts[1].revision,2);
    assert.match(ui.host.textContent,/Declined/);
  } finally { await ui.dispose(); }
});

test("a live edit on another device requires a new review, including when its parent is outside history", async () => {
  const action = { ...single("email"), itemId:"older" };
  const ui = await mount([action]);
  try {
    await click("Review draft");
    await ui.replace({ ...action, content:{ ...action.content, text:"Revised" }, revision:2 });
    assert.ok(![...dialog().querySelectorAll("button")].some(b=>b.textContent === "Send"));
    assert.doesNotMatch(dialog().textContent,/Revised/);
    await click("Review latest");
    assert.match(dialog().textContent,/Revised/);
    await click("Send");
    assert.deepEqual(ui.posts,[{ op:"send", revision:2 }]);
  } finally { await ui.dispose(); }
});

test("without an SMS provider the link is a handoff, never a delivery receipt", async () => {
  const ui = await mount([single()],threadKey({ threadId:"a", environmentId:"studio" }));
  try {
    assert.match(ui.paths[0], /environmentId=studio/);
    await click("Review draft");
    assert.ok(!dialog().querySelector("a"));
    await click("Prepare draft");
    assert.equal(dialog().querySelector("a").getAttribute("href"),"sms:+12025550123?body=Hello%20%26%20bye");
    assert.match(dialog().textContent,/can’t confirm/);
    assert.doesNotMatch(document.body.textContent,/Sent ·/);
  } finally { await ui.dispose(); }
});

test("offline and ambiguous sends never offer another delivery, old gateways keep the menu usable", async () => {
  const ui = await mount([single("email", "unknown")]);
  try {
    await click("Delivery unconfirmed");
    assert.match(dialog().textContent,/before sending another copy/);
    assert.ok(![...dialog().querySelectorAll("button")].some(b=>b.textContent === "Send"));
    assert.equal(ui.posts.length,0);
  } finally { await ui.dispose(); }
  const old = await mount([], "a", "unsupported");
  try {
    await act(async () => old.host.querySelector("p").dispatchEvent(new window.MouseEvent("contextmenu", { bubbles:true, cancelable:true })));
    assert.doesNotMatch(document.body.textContent,/Send to…/);
    assert.match(document.body.textContent,/Copy/);
  } finally { await old.dispose(); }
});

test("an unconfirmed Bot handoff offers one retry of the same draft; a refused email asks for a new review", async () => {
  const handoff = { ...single(), content:{ kind:"bot", to:{ slug:"beta", name:"Beta", threadId:"b", environmentId:"local" }, text:"Check" }, sender:"threebot", state:"unknown" };
  const ui = await mount([handoff]);
  try {
    await click("Delivery unconfirmed");
    assert.doesNotMatch(dialog().textContent,/before sending another copy/);
    const retry = button("Try again");
    await act(async () => { retry.click(); retry.click(); });
    assert.deepEqual(ui.posts,[{ op:"send", revision:1 }]);
    assert.equal(dialog(),null);
    assert.match(ui.host.textContent,/Sent · Beta/);
  } finally { await ui.dispose(); }
  const refused = await mount([single("email", "failed")]);
  try {
    await click("Send failed");
    assert.match(dialog().textContent,/Edit it and save to review it again/);
    assert.ok(![...dialog().querySelectorAll("button")].some(b=>b.textContent === "Send" || b.textContent === "Try again"));
  } finally { await refused.dispose(); }
});
