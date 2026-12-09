// Pure helpers for modes and name-list versions. Kept free of React so the
// rules the UI enforces are unit-tested in one place.
import type { Bindings, Mode, NameList, RuleDraft } from './service';

export type Slot = 'readonly_list' | 'write_list' | 'deny_list';
export type SlotTriple = Record<Slot, string | null>;

/**
 * Lists actually bound to a mode.
 *
 * The service keeps two tables: built-in modes (readonly / confirm / direct)
 * are bound through /name-list-bindings, the table each turn snapshots;
 * derived modes carry their own slots on the mode row (/modes/{id}). Reading
 * a built-in's slots off the mode row would always show "unbound".
 */
export function boundLists(mode: Mode, bindings: Bindings): SlotTriple {
  if (mode.builtin) {
    const row = bindings[mode.id];
    return { readonly_list: row?.readonly_list ?? null, write_list: row?.write_list ?? null, deny_list: row?.deny_list ?? null };
  }
  return { readonly_list: mode.readonly_list ?? null, write_list: mode.write_list ?? null, deny_list: mode.deny_list ?? null };
}

export function modesUsing(listId: string, modes: Mode[], bindings: Bindings): Mode[] {
  return modes.filter((mode) => Object.values(boundLists(mode, bindings)).includes(listId));
}

/**
 * Group list versions into lineages via parent_id, newest version first.
 * A fork whose parent is not in the set (retired) starts its own lineage.
 */
export function lineages(lists: NameList[]): NameList[][] {
  const byId = new Map(lists.map((list) => [list.id, list]));
  const rootOf = (list: NameList) => {
    let current = list;
    const seen = new Set<string>();
    while (current.parent_id && byId.has(current.parent_id) && !seen.has(current.id)) {
      seen.add(current.id);
      current = byId.get(current.parent_id)!;
    }
    return current.id;
  };
  const groups = new Map<string, NameList[]>();
  for (const list of lists) {
    const root = rootOf(list);
    groups.set(root, [...(groups.get(root) ?? []), list]);
  }
  const sorted = [...groups.values()].map((group) =>
    [...group].sort((a, b) => b.version - a.version || b.created_at - a.created_at));
  return sorted.sort((a, b) => (b[0]?.created_at ?? 0) - (a[0]?.created_at ?? 0));
}

export function diffRules(before: RuleDraft[], after: RuleDraft[]) {
  const old = new Map(before.map((rule) => [rule.rule_id, rule]));
  const next = new Map(after.map((rule) => [rule.rule_id, rule]));
  const same = (a: RuleDraft, b: RuleDraft) =>
    a.action === b.action && a.note === b.note && JSON.stringify([...a.hosts].sort()) === JSON.stringify([...b.hosts].sort());
  return {
    added: [...next.keys()].filter((id) => !old.has(id)),
    removed: [...old.keys()].filter((id) => !next.has(id)),
    changed: [...next.keys()].filter((id) => old.has(id) && !same(old.get(id)!, next.get(id)!)),
  };
}

export const parseHosts = (text: string) => [...new Set(text.split(/[,，\s]+/).map((h) => h.trim()).filter(Boolean))];

/** Mirrors the service's Rule model limits; duplicate ids would fail the insert. */
export function validateRules(rules: RuleDraft[]): string | null {
  if (rules.length > 500) return '一份名单最多 500 条规则';
  const ids = new Set<string>();
  for (const [index, rule] of rules.entries()) {
    const at = `第 ${index + 1} 条规则`;
    if (!rule.rule_id) return `${at}缺少规则 ID`;
    if (rule.rule_id.length > 100) return `${at}的规则 ID 超过 100 个字符`;
    if (!rule.action) return `${at}缺少动作`;
    if (rule.action.length > 100) return `${at}的动作超过 100 个字符`;
    if (rule.hosts.length > 50) return `${at}的主机标签超过 50 个`;
    if (rule.note.length > 500) return `${at}的说明超过 500 个字符`;
    if (ids.has(rule.rule_id)) return `规则 ID「${rule.rule_id}」重复`;
    ids.add(rule.rule_id);
  }
  return null;
}
