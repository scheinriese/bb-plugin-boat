// Where a pull request stands on GitHub (src/github.ts pullRequestStates):
// one read-only GraphQL query for up to 20, built only from a plain pull
// request link's owner, repo and number.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePullRequestUrl, pullRequestStatesQuery, readPullRequestStates } from "../src/github.ts";

test("GitHub is read with one bounded, read-only query; nothing but a pull request URL's parts reaches it", () => {
  assert.equal(parsePullRequestUrl("https://github.com/acme/web/pull/12")?.number, 12);
  for (const bad of ["https://github.com/acme/web/pull/12?x=1", "https://evil.example/acme/web/pull/1", 'https://github.com/acme/we"b/pull/1', "https://github.com/acme/web/issues/1"])
    assert.equal(parsePullRequestUrl(bad), null, bad);
  const urls = Array.from({ length: 25 }, (_, i) => `https://github.com/acme/web/pull/${i + 1}`);
  const { query, aliases } = pullRequestStatesQuery([...urls, 'https://github.com/a"b/c/pull/1']);
  assert.equal(aliases.size, 20, "one call answers 20 at most");
  assert.match(query, /^query \{ p0: repository\(owner: "acme", name: "web"\) \{ pullRequest\(number: 1\) \{ state \} \}/);
  assert.doesNotMatch(query, /mutation/);
  const states = readPullRequestStates({ data: { p0: { pullRequest: { state: "MERGED" } }, p1: { pullRequest: null }, p2: { pullRequest: { state: "CLOSED" } } } }, aliases);
  assert.deepEqual([...states], [[urls[0], "MERGED"], [urls[2], "CLOSED"]]);
});
