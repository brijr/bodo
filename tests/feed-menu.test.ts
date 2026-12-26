import { expect, test } from "bun:test";
import { Children, isValidElement, type ReactNode } from "react";
import type { PostKind } from "../src/shared/kinds";
import { FeedMenu } from "../src/web/components/FeedMenu";
import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from "../src/web/components/ui/dropdown-menu";

interface Group {
  value: string;
  onValueChange: (value: string) => void;
  rows: string[];
}

/** The two lists in the menu, which is not drawn while it is closed. */
function lists(node: ReactNode, group?: Group, found: Group[] = []): Group[] {
  Children.forEach(node, (child) => {
    if (!isValidElement(child)) return;
    const { type } = child;
    const props = child.props as Omit<Group, "rows"> & { children?: ReactNode };
    if (type === DropdownMenuRadioItem) group!.rows.push(props.value);
    const inside = type === DropdownMenuRadioGroup ? { value: props.value, onValueChange: props.onValueChange, rows: [] } : group;
    if (inside && inside !== group) found.push(inside);
    lists(props.children, inside, found);
  });
  return found;
}

test("picking a project never picks a kind of post, whatever the project is called", () => {
  const repos = ["docs", "done", "notes", "kind:", "project:docs"];
  let picks: Array<[string, string | null]> = [];
  const menu = (repo: string | null, kind: PostKind | null) =>
    lists(
      FeedMenu({
        repos, repo, kind, pulse: new Map(),
        onRepo: (r) => picks.push(["project", r]),
        onKind: (k) => picks.push(["kind", k]),
        onEverything: () => {},
      })
    );
  const [projects, kinds] = menu(null, null);
  const rows = [...projects!.rows, ...kinds!.rows];
  expect(new Set(rows).size).toBe(rows.length);
  // "All projects" and "All posts" come first
  for (const value of projects!.rows) projects!.onValueChange(value);
  expect(picks).toEqual([null, ...repos].map((r) => ["project", r]));
  picks = [];
  for (const value of kinds!.rows) kinds!.onValueChange(value);
  expect(picks).toEqual([null, "done", "answered", "progress", "notes"].map((k) => ["kind", k]));

  // One row in each list is marked, and only there
  const chosen = menu("done", "done");
  expect(chosen.map((g) => g.rows.indexOf(g.value))).toEqual([2, 1]);
  expect(menu(null, null).map((g) => g.rows.indexOf(g.value))).toEqual([0, 0]);
});
