import assert from "node:assert/strict";
import { test } from "node:test";
import { botBadge, canShareBot, inviteLink, joinTokenFromSearch, parseTeamUser, usernameValid, withoutJoinParam } from "../src/lib/team.ts";

const owner = { id: "owner", name: "Owner", role: "admin" as const, owner: true };
const member = { id: "u1", name: "Sam", role: "member" as const, owner: false };

test("parseTeamUser accepts the session user and rejects anything malformed", () => {
  assert.deepEqual(parseTeamUser({ id: "u1", name: "Sam", role: "member", owner: false, extra: 1 }), member);
  assert.deepEqual(parseTeamUser({ id: "owner", name: "Owner", role: "admin", owner: true }), owner);
  for (const value of [null, "u1", {}, { id: "", name: "x", role: "admin" }, { id: "u1", name: "Sam", role: "boss" }, { id: 1, name: "Sam", role: "member" }]) {
    assert.equal(parseTeamUser(value), null);
  }
});

test("invite tokens come from ?join= and leave the address cleanly", () => {
  assert.equal(joinTokenFromSearch("?join=abcdefghijklmnopqrstuvwx&bot=a"), "abcdefghijklmnopqrstuvwx");
  assert.equal(joinTokenFromSearch("?join=short"), null);
  assert.equal(joinTokenFromSearch("?join=has%20space%20in%20it%20xxxxx"), null);
  assert.equal(joinTokenFromSearch("?bot=a"), null);
  assert.equal(withoutJoinParam("https://bot.example/?join=abc&bot=a#x"), "/?bot=a#x");
  assert.equal(withoutJoinParam("https://bot.example/app/?join=abc"), "/app/");
  assert.equal(inviteLink("/?join=tok", "https://team.example"), "https://team.example/?join=tok");
});

test("usernames follow the gateway's rule", () => {
  for (const ok of ["sam", "sam.lee", "s2", " Sam_Lee-2 "]) assert.equal(usernameValid(ok), true, ok);
  for (const bad of ["s", ".sam", "sam lee", "x".repeat(33), "sam@home"]) assert.equal(usernameValid(bad), false, bad);
});

test("only admins and a Bot's owner may share it, and only in team mode", () => {
  const mine = { slug: "a", ownerId: "u1", visibility: "private" as const, ownerName: "Sam", mine: true };
  const theirs = { slug: "b", ownerId: "owner", visibility: "shared" as const, ownerName: "Owner", mine: false };
  assert.equal(canShareBot(true, member, mine), true);
  assert.equal(canShareBot(true, member, theirs), false);
  assert.equal(canShareBot(true, owner, theirs), true);
  assert.equal(canShareBot(false, owner, theirs), false);
  assert.equal(canShareBot(true, null, mine), false);
});

test("the sidebar badge shows a lock on private Bots and the owner on someone else's", () => {
  assert.deepEqual(botBadge(true, { slug: "a", ownerId: "u1", visibility: "private", ownerName: "Sam", mine: true }), { private: true, owner: null });
  assert.deepEqual(botBadge(true, { slug: "b", ownerId: "owner", visibility: "shared", ownerName: "Owner", mine: false }), { private: false, owner: "Owner" });
  assert.equal(botBadge(true, { slug: "c", ownerId: "u1", visibility: "shared", ownerName: "Sam", mine: true }), null);
  assert.equal(botBadge(false, { slug: "b", ownerId: "owner", visibility: "private", ownerName: "Owner", mine: false }), null);
  assert.equal(botBadge(true, undefined), null);
});
