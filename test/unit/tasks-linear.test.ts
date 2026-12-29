import { describe, expect, it } from "vitest";
import { linearBadge, linearConfig, workspaceLinearIssues } from "../../client/tasks/linear";

describe("Linear issue badges", () => {
  const config = linearConfig("own", { organization: "example", teamKeys: "eng, B2" });
  const local = { id: "own", local: true };
  const remote = { id: "other", local: false };

  it.each([
    ["user/eng-7-fix", "Review B2-22", "ENG-7"],
    ["user/misc-3-fix-b2-51", "Review ENG-9", "B2-51"],
    ["user/eng-01-fix", "Review eng-8 [ENG-9]", "ENG-9"],
    ["user/eng-7b", "Fix utf-8 and misc-2", null],
    ["user/misc-5-fix", "Review MISC-6", null],
    ["user/eng-0", "Re-ENG-4", null],
  ])("matches branch %s before uppercase PR %s with a team filter", (branch, title, id) => {
    const badge = linearBadge({ branch, pullRequest: { title } }, local, config);
    expect(badge).toEqual(id ? { id, url: `https://linear.app/example/issue/${id}` } : null);
  });

  it("only accepts path-segment starts without team keys, and no inferred organization", () => {
    expect(linearBadge({ branch: "user/fix-utf-8" })).toBeNull();
    expect(linearBadge({ branch: "user/fix-utf-8/a9-2_test" })).toEqual({ id: "A9-2", url: null });
    expect(linearBadge({ branch: "main", pullRequest: { title: "Fix eng-7" } })).toBeNull();
    expect(linearBadge({ branch: "TooLongTeam-9" })).toBeNull();
    expect(linearBadge({ branch: "main", pullRequest: { title: "Fix ENG-7" } }, local,
      linearConfig("own", { organization: "org/../spoof", teamKeys: "" }))).toEqual({ id: "ENG-7", url: null });
  });

  it("links only the matching issue, strips query, fragment and title, and never reuses a different issue's slug", () => {
    const linearIssues = workspaceLinearIssues([
      "https://linear.app/other/issue/WEB-7",
      { url: "https://linear.app/example/issue/ENG-17/fix-the-ui?from=board#comment" },
    ]);
    expect(linearBadge({ branch: "eng-17", linearIssues }, remote, config)).toEqual({ id: "ENG-17", url: "https://linear.app/example/issue/ENG-17" });
    expect(linearBadge({ branch: "eng-18", linearIssues }, remote, config)).toEqual({ id: "WEB-7", url: "https://linear.app/other/issue/WEB-7" });
    expect(linearBadge({ branch: null, linearIssues }, local, config)?.id).toBe("ENG-17");
    expect(linearBadge({ branch: null, linearIssues }, remote, config)?.url).toBe("https://linear.app/other/issue/WEB-7");
    const conflicting = workspaceLinearIssues(["https://linear.app/one/issue/ENG-17", "https://linear.app/two/issue/ENG-17"]);
    expect(linearBadge({ branch: "eng-17", linearIssues: conflicting }, local, config)).toEqual({ id: "ENG-17", url: null });
    expect(linearBadge({ branch: "feature/node-20", linearIssues: conflicting })).toEqual({ id: "ENG-17", url: null });
  });

  it.each(["修复-标题", "%E4%BF%AE%E5%A4%8D", "fix%20layout"])("preserves the explicit workspace with title %s", (title) => {
    const url = "https://linear.app/other/issue/ENG-17";
    const source = { branch: "eng-17", linearIssues: workspaceLinearIssues([`${url}/${title}?ref=board`]) };
    expect(linearBadge(source, local, config)).toEqual({ id: "ENG-17", url: null });
    expect(linearBadge(source, remote, config)).toEqual({ id: "ENG-17", url });
  });

  it("prefers an explicit branch match, then an explicit PR match, then the first eligible metadata link", () => {
    const linearIssues = workspaceLinearIssues([
      "https://linear.app/demo/issue/ENG-7",
      "https://linear.app/demo/issue/ENG-8",
      "https://linear.app/demo/issue/ENG-9",
    ]);
    const lookup = (branch: string, title: string) => linearBadge({ branch, pullRequest: { title }, linearIssues });
    expect(lookup("feature/node-20-upgrade", "Fix UTF-8")).toEqual({ id: "ENG-7", url: "https://linear.app/demo/issue/ENG-7" });
    expect(lookup("feature/node-20-upgrade", "Fix UTF-8 [ENG-8]")?.id).toBe("ENG-8");
    expect(lookup("feature/node-20-upgrade/eng-9-fix", "Review ENG-8")?.id).toBe("ENG-9");
    expect(linearBadge({ branch: null, pullRequest: { title: "Fix UTF-8" } })).toEqual({ id: "UTF-8", url: null });
  });

  it("never synthesizes a URL from a configured slug when explicit links conflict or are filtered", () => {
    const lookup = (branch: string, ...urls: string[]) => linearBadge({ branch, linearIssues: workspaceLinearIssues(urls) }, local, config);
    expect(lookup("eng-7", "https://linear.app/elsewhere/issue/ENG-7")).toEqual({ id: "ENG-7", url: null });
    expect(lookup("eng-7", "https://linear.app/example/issue/WEB-7")).toEqual({ id: "ENG-7", url: null });
    expect(lookup("web-7", "https://linear.app/example/issue/WEB-7")).toBeNull();
    expect(lookup("eng-7", "https://linear.app/example/issue/ENG-8")).toEqual({ id: "ENG-8", url: "https://linear.app/example/issue/ENG-8" });
    expect(lookup("eng-7", "https://linear.app/example/issue/ENG-7", "https://linear.app/elsewhere/issue/ENG-7"))
      .toEqual({ id: "ENG-7", url: null });
    expect(lookup("eng-7", "https://linear.app/elsewhere/issue/ENG-7", "https://linear.app/example/issue/B2-4"))
      .toEqual({ id: "B2-4", url: "https://linear.app/example/issue/B2-4" });
  });

  it.each([
    "http://linear.app/org/issue/ENG-1", "https://linear.app.evil.test/org/issue/ENG-1",
    "https://evil.test@linear.app/org/issue/ENG-1", "https://linear.app@evil.test/org/issue/ENG-1", // privacy:allow -- synthetic URL userinfo, not email
    "https://linear.app:443/org/issue/ENG-1", "https://linear.app/org%2Fspoof/issue/ENG-1",
    "https://linear.app/org/issue/ENG-01", "https://linear.app/org/issue/ENG-1/../other",
    "https://linear.app/org/issue/ENG-1\\spoof", "https://linear.app/org/issue/ENG-1%2Fextra",
    "https://linear.app/org/issue/ENG-1/a/b", "https://linear.app/org/issue/ENG-1\n",
    "https://linear.app/org/issue/ENG-1/a%2Fb", "https://linear.app/org/issue/ENG-1/%2e%2e",
    "https://linear.app/org/issue/ENG-1/%5cspoof", "https://linear.app/org/issue/ENG-1/%FF",
    "javascript:alert(1)", null, {}, 1,
  ])("rejects malformed or lookalike metadata %j", (url) => {
    expect(workspaceLinearIssues([{ url }, url])).toBeUndefined();
  });

  it("checks both ownership and the exact host ID", () => {
    expect(linearBadge({ branch: "eng-23" }, { ...remote, local: true }, config)?.url).toBeNull();
    expect(linearBadge({ branch: "eng-23" }, { ...local, local: false }, config)?.url).toBeNull();
  });
});
