import { expect, test } from "bun:test";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import type { PostKind } from "../src/shared/kinds";
import { FeedMenu } from "../src/web/components/FeedMenu";
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem } from "../src/web/components/ui/dropdown-menu";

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

/** The first of these in the menu, wherever it is. */
function find(node: ReactNode, wanted: unknown): ReactElement<{ children?: ReactNode; className?: string; onClick?: () => void }> | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode }>(child)) continue;
    const found = child.type === wanted ? child : find(child.props.children, wanted);
    if (found) return found;
  }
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
        onCompose: () => {},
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

test("on a phone the last row starts something new", () => {
  let composed = 0;
  const nothing = () => {};
  const menu = FeedMenu({
    repos: ["docs"], repo: null, kind: null, pulse: new Map(), onRepo: nothing, onKind: nothing, onEverything: nothing,
    onCompose: () => composed++,
  });
  const last = Children.toArray(find(menu, DropdownMenuContent)!.props.children).at(-1);
  const row = find(menu, DropdownMenuItem)!;
  expect(isValidElement(last) && last.type).toBe(DropdownMenuItem);
  expect(row.props.children).toBe("New thread or note");
  // A wider header has a button for it
  expect(row.props.className).toContain("sm:hidden");
  row.props.onClick!();
  expect(composed).toBe(1);
});
