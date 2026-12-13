//! Sidebar thread nesting: flatten a thread list into parent/child
//! rows and group threads by project.
//!
//! Relationship and ordering follow the web sidebar
//! (`groupSidebarNestedThreads` in `packages/client-runtime`): a
//! thread nests under the parent its metadata names, children render
//! oldest first, and collapsing a parent hides its whole subtree.
//! The spike adaptation is visibility: the spike's settled rule
//! (hidden when settled, unless shown, working, waiting, or
//! selected) instead of the web's live-shell rule. Child order uses
//! `created_at` when decoded, else `updated_at`. Eligibility for
//! nesting (subagent/delegated relationships) is decided by whoever
//! decodes `ThreadMeta::parent_id`; this module only honors it.

use crate::model::Project;
use crate::session::Thread;
use crate::tree;
use std::cmp::{Ordering, Reverse};
use std::collections::{BTreeMap, BTreeSet};

use super::state::{
    sort_threads_by_activity, thread_activity_key, ProjectGroup, MAESTRO_PROJECT_ID,
    SUITES_PROJECT_ID,
};

/// One flattened sidebar row. `depth` is 0 for roots; `has_children`
/// counts included children (before collapse pruning); `collapsed`
/// mirrors membership of [`parent_key`] in the caller's set.
/// `selected_descendant` is set only on a visible collapsed row
/// whose hidden subtree contains the selected thread.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Row {
    pub thread: Thread,
    pub depth: usize,
    pub has_children: bool,
    pub collapsed: bool,
    pub selected_descendant: bool,
}

/// Collapse-set key for a parent thread: its id behind a NUL prefix,
/// so parent keys never collide with project ids or raw thread ids
/// held in the same set.
pub fn parent_key(id: &str) -> String {
    format!("\u{0}{id}")
}

/// Children oldest first, mirroring the web's `createdAt` order:
/// the decoded creation stamp when present, else `updated_at`.
fn child_stamp(thread: &Thread) -> &str {
    match thread.meta.created_at.as_deref() {
        Some(created) if !created.trim().is_empty() => created,
        _ => &thread.updated_at,
    }
}

fn child_order(a: &Thread, b: &Thread) -> Ordering {
    child_stamp(a)
        .cmp(child_stamp(b))
        .then_with(|| a.title.cmp(&b.title))
        .then_with(|| a.id.cmp(&b.id))
}

/// Index of `child`'s parent within `by_id`, if named and present.
///
/// `parent_id` may arrive already scoped (exact match) or as the raw
/// thread id of the child's own environment; for a linked child the
/// raw form is re-scoped to that environment via `tree::scoped` so
/// same-id threads on other environments never adopt it.
fn resolve_parent(child: &Thread, by_id: &BTreeMap<String, usize>) -> Option<usize> {
    let parent = child.meta.parent_id.as_deref()?.trim();
    if parent.is_empty() {
        return None;
    }
    if let Some((env, _)) = tree::linked(&child.id) {
        // A raw parent id belongs to the child's environment: scope
        // it there first, and never fall back to a plain local thread
        // of the same raw id. An already-scoped parent id still
        // matches exactly (a delegated parent on another environment).
        if let Some(&index) = by_id.get(&tree::scoped("", &env, parent)) {
            return Some(index);
        }
        return if parent.starts_with('\u{0}') {
            by_id.get(parent).copied()
        } else {
            None
        };
    }
    by_id.get(parent).copied()
}

/// Flatten `threads` into display rows: roots latest-first, each
/// followed by its included subtree (children oldest first).
///
/// A thread is included when it is visible by the settled rule
/// (`show_settled`, unsettled, working, waiting, or `selected`), or
/// when it is an ancestor of an included thread, so settled parents
/// of visible children stay as rows. A parent whose [`parent_key`]
/// is in `collapsed` emits its own row and hides its subtree.
/// Parents absent from `threads`, self-parents, and cycles are
/// bounded: orphans and self-parents render as roots, a cycle
/// renders from its latest member as a root, and every included
/// thread appears exactly once (duplicate input ids keep the first).
pub fn rows(
    threads: &[Thread],
    collapsed: &BTreeSet<String>,
    show_settled: bool,
    selected: Option<&str>,
) -> Vec<Row> {
    let mut nodes: Vec<Thread> = Vec::new();
    let mut by_id: BTreeMap<String, usize> = BTreeMap::new();
    for thread in threads {
        if !by_id.contains_key(&thread.id) {
            by_id.insert(thread.id.clone(), nodes.len());
            nodes.push(thread.clone());
        }
    }
    let count = nodes.len();
    // Exact scoped lookup only: a raw id never resolves to a linked
    // thread, matching the `selected` visibility check below.
    let selected_index = selected.and_then(|id| by_id.get(id).copied());

    let mut parent_of: Vec<Option<usize>> = vec![None; count];
    let mut children: Vec<Vec<usize>> = vec![Vec::new(); count];
    for (index, thread) in nodes.iter().enumerate() {
        // Coordinator projects (Maestro/Suites) never nest, mirroring
        // the web's coordinator-project exclusion.
        let parent = resolve_parent(thread, &by_id)
            .filter(|&p| p != index)
            .filter(|&p| {
                nodes[p].project_id != MAESTRO_PROJECT_ID
                    && nodes[p].project_id != SUITES_PROJECT_ID
            });
        if let Some(parent) = parent {
            parent_of[index] = Some(parent);
            children[parent].push(index);
        }
    }
    for siblings in &mut children {
        siblings.sort_by(|&a, &b| child_order(&nodes[a], &nodes[b]));
    }

    // Included = base-visible, plus every ancestor of a base-visible
    // thread. Stop at an already-included node (its ancestors are
    // marked), which also bounds the walk when parents cycle.
    let mut included = vec![false; count];
    for (index, thread) in nodes.iter().enumerate() {
        let visible = show_settled
            || !thread.meta.settled
            || thread.working
            || thread.meta.waiting
            || selected == Some(thread.id.as_str());
        if !visible {
            continue;
        }
        let mut current = Some(index);
        while let Some(node) = current {
            if included[node] {
                break;
            }
            included[node] = true;
            current = parent_of[node];
        }
    }

    let mut roots: Vec<usize> = (0..count).filter(|&i| parent_of[i].is_none()).collect();
    roots.sort_by_cached_key(|&i| thread_activity_key(&nodes[i]));
    // Latest-first scan for seeding a row set whose members all have
    // parents (a cycle) after the true roots are exhausted.
    let mut latest_order: Vec<usize> = (0..count).collect();
    latest_order.sort_by_cached_key(|&i| thread_activity_key(&nodes[i]));

    // `claimed` marks every node the walk has taken responsibility
    // for: roots and pushed children, plus the whole hidden subtree
    // of a collapsed parent (marked without emitting), so the cycle
    // reseeding below can never leak hidden rows as new roots.
    let mut claimed = vec![false; count];
    let mut emitted = vec![false; count];
    let mut stack: Vec<(usize, usize)> = Vec::new();
    for &root in roots.iter().rev() {
        claimed[root] = true;
        stack.push((root, 0));
    }
    let mut out: Vec<Row> = Vec::new();
    loop {
        while let Some((index, depth)) = stack.pop() {
            if emitted[index] || !included[index] {
                continue;
            }
            emitted[index] = true;
            let is_collapsed = collapsed.contains(&parent_key(&nodes[index].id));
            // The hidden-subtree walk claims each hidden node once,
            // so only the visible collapsed row that hid the selected
            // thread flags it; already-claimed nodes (visible rows,
            // cycle back-edges) are skipped, and folds below this
            // row hide inside it without emitting.
            let mut selected_descendant = false;
            if is_collapsed {
                let mut walk: Vec<usize> = children[index].clone();
                while let Some(node) = walk.pop() {
                    if claimed[node] {
                        continue;
                    }
                    claimed[node] = true;
                    if Some(node) == selected_index {
                        selected_descendant = true;
                    }
                    walk.extend(children[node].iter().copied());
                }
            }
            out.push(Row {
                thread: nodes[index].clone(),
                depth,
                has_children: children[index].iter().any(|&child| included[child]),
                collapsed: is_collapsed,
                selected_descendant,
            });
            if is_collapsed {
                continue;
            }
            for &child in children[index].iter().rev() {
                if !claimed[child] {
                    claimed[child] = true;
                    stack.push((child, depth + 1));
                }
            }
        }
        // Remaining unclaimed included nodes form components whose
        // members all have parents here: parent cycles with trees
        // hanging off them. Peel childless members away so the seed
        // is the latest thread actually on a cycle, never a leaf.
        let in_remaining: Vec<bool> = (0..count).map(|i| included[i] && !claimed[i]).collect();
        if !in_remaining.iter().any(|&pending| pending) {
            break;
        }
        let mut child_count: Vec<usize> = (0..count)
            .map(|i| {
                children[i]
                    .iter()
                    .filter(|&&child| in_remaining[child])
                    .count()
            })
            .collect();
        let mut peeled = vec![false; count];
        let mut peel: Vec<usize> = (0..count)
            .filter(|&i| in_remaining[i] && child_count[i] == 0)
            .collect();
        while let Some(node) = peel.pop() {
            if peeled[node] {
                continue;
            }
            peeled[node] = true;
            if let Some(parent) = parent_of[node].filter(|&p| in_remaining[p] && !peeled[p]) {
                child_count[parent] -= 1;
                if child_count[parent] == 0 {
                    peel.push(parent);
                }
            }
        }
        let seed = latest_order
            .iter()
            .copied()
            .find(|&i| in_remaining[i] && !peeled[i])
            .or_else(|| latest_order.iter().copied().find(|&i| in_remaining[i]));
        let Some(seed) = seed else {
            break;
        };
        claimed[seed] = true;
        stack.push((seed, 0));
    }
    out
}

/// Group `threads` by project: known projects first, ordered by
/// their latest thread activity (empty projects last among known),
/// then one trailing "No project" group (empty id) holding every
/// thread with no matching project. Duplicate projects and
/// duplicate thread ids keep their first occurrence, so no group
/// or thread repeats. Threads inside a group are latest-first
/// (`sort_threads_by_activity`).
pub fn groups(projects: &[Project], threads: &[Thread]) -> Vec<ProjectGroup> {
    let mut seen_threads: BTreeSet<&str> = BTreeSet::new();
    let mut unique_threads: Vec<&Thread> = Vec::new();
    for thread in threads {
        if seen_threads.insert(thread.id.as_str()) {
            unique_threads.push(thread);
        }
    }

    let mut known: Vec<ProjectGroup> = Vec::new();
    let mut known_pos: BTreeMap<String, usize> = BTreeMap::new();
    for project in projects {
        if project.id.is_empty() || known_pos.contains_key(&project.id) {
            continue;
        }
        known_pos.insert(project.id.clone(), known.len());
        known.push(ProjectGroup {
            project: project.clone(),
            threads: Vec::new(),
        });
    }

    // Every thread with no matching project — empty or unknown id —
    // trails in one "No project" group (empty id), mirroring the web
    // sidebar. Unknown project ids are never exposed as group names.
    let mut no_project: Option<ProjectGroup> = None;
    for thread in unique_threads {
        match known_pos.get(&thread.project_id) {
            Some(&pos) => known[pos].threads.push(thread.clone()),
            None => {
                no_project
                    .get_or_insert(ProjectGroup {
                        project: Project {
                            id: String::new(),
                            name: "No project".to_string(),
                        },
                        threads: Vec::new(),
                    })
                    .threads
                    .push(thread.clone());
            }
        }
    }

    for group in &mut known {
        sort_threads_by_activity(&mut group.threads);
    }
    // Nonempty folders first, newest parsed activity first, computed
    // once per folder. The stable cached-key sort keeps input order
    // for equal activity and for empty folders (no name tie-break),
    // mirroring web `orderSidebarProjectFolders`.
    known.sort_by_cached_key(|group| {
        let newest = group
            .threads
            .iter()
            .filter_map(|t| t.sidebar_activity_ms())
            .max();
        (u8::from(group.threads.is_empty()), Reverse(newest))
    });
    if let Some(mut trailing) = no_project {
        sort_threads_by_activity(&mut trailing.threads);
        known.push(trailing);
    }
    known
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::ThreadMeta;

    fn meta(parent: Option<&str>, waiting: bool, settled: bool) -> ThreadMeta {
        ThreadMeta {
            parent_id: parent.map(str::to_string),
            waiting,
            settled,
            ..ThreadMeta::default()
        }
    }

    fn thread(id: &str, updated: &str) -> Thread {
        thread_full(id, "p1", id, updated, false, ThreadMeta::default())
    }

    fn thread_full(
        id: &str,
        project: &str,
        title: &str,
        updated: &str,
        working: bool,
        meta: ThreadMeta,
    ) -> Thread {
        Thread {
            id: id.to_string(),
            project_id: project.to_string(),
            title: title.to_string(),
            updated_at: updated.to_string(),
            working,
            meta,
        }
    }

    fn child(id: &str, parent: &str, updated: &str) -> Thread {
        thread_full(
            id,
            "p1",
            id,
            updated,
            false,
            meta(Some(parent), false, false),
        )
    }

    fn settled_child(id: &str, parent: &str, updated: &str) -> Thread {
        thread_full(
            id,
            "p1",
            id,
            updated,
            false,
            meta(Some(parent), false, true),
        )
    }

    fn settled_root(id: &str, updated: &str) -> Thread {
        thread_full(id, "p1", id, updated, false, meta(None, false, true))
    }

    fn ids(rows: &[Row]) -> Vec<(&str, usize)> {
        rows.iter()
            .map(|r| (r.thread.id.as_str(), r.depth))
            .collect()
    }

    fn flagged(rows: &[Row]) -> Vec<&str> {
        rows.iter()
            .filter(|r| r.selected_descendant)
            .map(|r| r.thread.id.as_str())
            .collect()
    }

    #[test]
    fn parent_key_is_nul_prefixed_and_namespaced() {
        assert_eq!(parent_key("t1"), "\u{0}t1");
        assert_ne!(parent_key("p1"), "p1");
        assert_ne!(parent_key("a"), parent_key("b"));
        // A raw id in the set (a project collapse) never collapses a
        // parent row; only the prefixed key does.
        let threads = vec![
            thread("parent", "2026-12-10T10:00:00Z"),
            child("kid", "parent", "2026-12-11T10:00:00Z"),
        ];
        let raw = BTreeSet::from(["parent".to_string()]);
        assert_eq!(rows(&threads, &raw, false, None).len(), 2);
        let prefixed = BTreeSet::from([parent_key("parent")]);
        let collapsed = rows(&threads, &prefixed, false, None);
        assert_eq!(collapsed.len(), 1);
        assert!(collapsed[0].collapsed && collapsed[0].has_children);
    }

    #[test]
    fn settled_parent_of_visible_child_is_kept_settled_sibling_hidden() {
        let threads = vec![
            settled_root("parent", "2026-12-10T10:00:00Z"),
            child("visible-kid", "parent", "2026-12-11T10:00:00Z"),
            settled_child("settled-kid", "parent", "2026-12-12T10:00:00Z"),
        ];
        let hidden_settled = rows(&threads, &BTreeSet::new(), false, None);
        assert_eq!(
            ids(&hidden_settled),
            vec![("parent", 0), ("visible-kid", 1)]
        );
        assert!(hidden_settled[0].has_children);
        assert!(!hidden_settled[1].has_children);
        // Show settled brings the settled sibling back, oldest first.
        let shown = rows(&threads, &BTreeSet::new(), true, None);
        assert_eq!(
            ids(&shown),
            vec![("parent", 0), ("visible-kid", 1), ("settled-kid", 1)]
        );
    }

    #[test]
    fn settled_ancestors_chain_through_multiple_levels() {
        let threads = vec![
            settled_root("grandparent", "2026-12-09T10:00:00Z"),
            settled_child("parent", "grandparent", "2026-12-10T10:00:00Z"),
            child("kid", "parent", "2026-12-11T10:00:00Z"),
            settled_root("lonely-settled", "2026-12-13T10:00:00Z"),
        ];
        let rows = rows(&threads, &BTreeSet::new(), false, None);
        assert_eq!(
            ids(&rows),
            vec![("grandparent", 0), ("parent", 1), ("kid", 2)]
        );
    }

    #[test]
    fn working_waiting_and_selected_settled_threads_are_protected() {
        let working = thread_full(
            "working",
            "p1",
            "working",
            "2026-12-12T10:00:00Z",
            true,
            meta(None, false, true),
        );
        let waiting = thread_full(
            "waiting",
            "p1",
            "waiting",
            "2026-12-11T10:00:00Z",
            false,
            meta(None, true, true),
        );
        let picked = settled_root("picked", "2026-12-10T10:00:00Z");
        let plain = settled_root("plain", "2026-12-13T10:00:00Z");
        let all = vec![plain, working, waiting, picked];
        let protected = rows(&all, &BTreeSet::new(), false, Some("picked"));
        assert_eq!(
            ids(&protected),
            vec![("working", 0), ("waiting", 0), ("picked", 0)]
        );
        // A settled parent of a protected child is kept too.
        let threads = vec![
            settled_root("parent", "2026-12-10T10:00:00Z"),
            thread_full(
                "working-kid",
                "p1",
                "working-kid",
                "2026-12-11T10:00:00Z",
                true,
                meta(Some("parent"), false, true),
            ),
        ];
        assert_eq!(
            ids(&rows(&threads, &BTreeSet::new(), false, None)),
            vec![("parent", 0), ("working-kid", 1)]
        );
    }

    #[test]
    fn roots_latest_first_children_oldest_first() {
        let threads = vec![
            thread("root-old", "2026-12-09T10:00:00Z"),
            thread("root-new", "2026-12-12T10:00:00Z"),
            child("kid-new", "root-old", "2026-12-11T10:00:00Z"),
            child("kid-old", "root-old", "2026-12-10T10:00:00Z"),
        ];
        assert_eq!(
            ids(&rows(&threads, &BTreeSet::new(), false, None)),
            vec![
                ("root-new", 0),
                ("root-old", 0),
                ("kid-old", 1),
                ("kid-new", 1)
            ]
        );
    }

    #[test]
    fn children_order_by_created_at_when_present() {
        let created_child = |id: &str, created: &str, updated: &str| {
            thread_full(
                id,
                "p1",
                id,
                updated,
                false,
                ThreadMeta {
                    parent_id: Some("root".to_string()),
                    created_at: Some(created.to_string()),
                    ..ThreadMeta::default()
                },
            )
        };
        let threads = vec![
            thread("root", "2026-12-13T10:00:00Z"),
            // Newest updated_at, but created first: created_at wins.
            created_child(
                "created-first",
                "2026-12-01T10:00:00Z",
                "2026-12-12T10:00:00Z",
            ),
            created_child(
                "created-second",
                "2026-12-02T10:00:00Z",
                "2026-12-10T10:00:00Z",
            ),
            // No created_at: falls back to updated_at.
            child("no-created", "root", "2026-12-03T10:00:00Z"),
        ];
        assert_eq!(
            ids(&rows(&threads, &BTreeSet::new(), false, None)),
            vec![
                ("root", 0),
                ("created-first", 1),
                ("created-second", 1),
                ("no-created", 1)
            ]
        );
    }

    #[test]
    fn coordinator_projects_never_nest() {
        for project_id in [MAESTRO_PROJECT_ID, SUITES_PROJECT_ID] {
            let threads = vec![
                thread_full(
                    "coord-parent",
                    project_id,
                    "coord-parent",
                    "2026-12-10T10:00:00Z",
                    false,
                    ThreadMeta::default(),
                ),
                child("kid", "coord-parent", "2026-12-11T10:00:00Z"),
            ];
            let out = rows(&threads, &BTreeSet::new(), false, None);
            assert_eq!(
                ids(&out),
                vec![("kid", 0), ("coord-parent", 0)],
                "kid must stay a root under a coordinator parent ({project_id})"
            );
            assert!(!out.iter().any(|r| r.has_children));
        }
    }

    #[test]
    fn nested_collapse_hides_only_the_collapsed_subtree() {
        let threads = vec![
            thread("a", "2026-12-09T10:00:00Z"),
            child("b", "a", "2026-12-10T10:00:00Z"),
            child("c", "b", "2026-12-11T10:00:00Z"),
            child("d", "c", "2026-12-12T10:00:00Z"),
            thread("side", "2026-12-13T10:00:00Z"),
        ];
        let at_b = BTreeSet::from([parent_key("b")]);
        let collapsed_b = rows(&threads, &at_b, false, None);
        assert_eq!(ids(&collapsed_b), vec![("side", 0), ("a", 0), ("b", 1)]);
        assert!(collapsed_b[2].collapsed && collapsed_b[2].has_children);
        assert!(!collapsed_b[1].collapsed);
        let at_a = BTreeSet::from([parent_key("a")]);
        assert_eq!(
            ids(&rows(&threads, &at_a, false, None)),
            vec![("side", 0), ("a", 0)]
        );
    }

    #[test]
    fn selected_descendant_marks_only_the_visible_collapsed_ancestor() {
        // Chain a -> b -> c -> d, with d selected.
        let threads = vec![
            thread("a", "2026-12-09T10:00:00Z"),
            child("b", "a", "2026-12-10T10:00:00Z"),
            child("c", "b", "2026-12-11T10:00:00Z"),
            child("d", "c", "2026-12-12T10:00:00Z"),
        ];
        // Single fold at the root: b and c stay open in the graph,
        // but only the visible collapsed row a can flag.
        let at_a = BTreeSet::from([parent_key("a")]);
        let folded = rows(&threads, &at_a, false, Some("d"));
        assert_eq!(ids(&folded), vec![("a", 0)]);
        assert_eq!(flagged(&folded), vec!["a"]);
        // Nested fold under an open ancestor: a does not flag.
        let at_b = BTreeSet::from([parent_key("b")]);
        let nested = rows(&threads, &at_b, false, Some("d"));
        assert_eq!(ids(&nested), vec![("a", 0), ("b", 1)]);
        assert_eq!(flagged(&nested), vec!["b"]);
        // Multi-fold: the lower folds are hidden inside a, so a is
        // the only row and the only flag.
        let all_folded = BTreeSet::from([parent_key("a"), parent_key("b"), parent_key("c")]);
        let folded = rows(&threads, &all_folded, false, Some("d"));
        assert_eq!(ids(&folded), vec![("a", 0)]);
        assert_eq!(flagged(&folded), vec!["a"]);
        // Reopening a exposes the next fold, which takes the flag.
        let reopened = BTreeSet::from([parent_key("b"), parent_key("c")]);
        let reopened_rows = rows(&threads, &reopened, false, Some("d"));
        assert_eq!(ids(&reopened_rows), vec![("a", 0), ("b", 1)]);
        assert_eq!(flagged(&reopened_rows), vec!["b"]);
        // Fully reopened: d is visible and exact, nothing flags.
        let open = rows(&threads, &BTreeSet::new(), false, Some("d"));
        assert_eq!(
            ids(&open),
            vec![("a", 0), ("b", 1), ("c", 2), ("d", 3)]
        );
        assert!(flagged(&open).is_empty());
        assert!(!open[3].selected_descendant);
        // No selection, or a selection outside the subtree: no flag.
        assert!(flagged(&rows(&threads, &at_a, false, None)).is_empty());
        assert!(flagged(&rows(&threads, &at_a, false, Some("a"))).is_empty());
    }

    #[test]
    fn selected_descendant_cycle_never_flags_a_visible_selected() {
        // Two-node cycle a <-> b; b seeds the rows as the latest.
        let threads = vec![
            child("a", "b", "2026-12-10T10:00:00Z"),
            child("b", "a", "2026-12-11T10:00:00Z"),
        ];
        // Selected a hidden under the collapsed seed b.
        let at_b = BTreeSet::from([parent_key("b")]);
        let folded = rows(&threads, &at_b, false, Some("a"));
        assert_eq!(ids(&folded), vec![("b", 0)]);
        assert_eq!(flagged(&folded), vec!["b"]);
        // Selected b is the visible seed: a's cycle edge back to b
        // is not a hidden subtree, even when a itself is collapsed.
        let at_a = BTreeSet::from([parent_key("a")]);
        let visible_rows = rows(&threads, &at_a, false, Some("b"));
        assert_eq!(ids(&visible_rows), vec![("b", 0), ("a", 1)]);
        assert!(flagged(&visible_rows).is_empty());
        // The collapsed row itself is never its own descendant.
        let self_folded = rows(&threads, &at_b, false, Some("b"));
        assert!(flagged(&self_folded).is_empty());
    }

    #[test]
    fn selected_descendant_scoped_selection_never_matches_raw_id() {
        let primary = "env-primary";
        let linked_parent = tree::scoped(primary, "env-b", "parent");
        let linked_kid = tree::scoped(primary, "env-b", "kid");
        let threads = vec![
            thread_full(
                &linked_parent,
                "p1",
                "parent",
                "2026-12-10T10:00:00Z",
                false,
                ThreadMeta::default(),
            ),
            // Settled, so only an exact scoped selection keeps it
            // included at all; its raw parent id re-scopes to env-b.
            thread_full(
                &linked_kid,
                "p1",
                "kid",
                "2026-12-11T10:00:00Z",
                false,
                meta(Some("parent"), false, true),
            ),
            // A local parent with the same raw id must not flag.
            thread("parent", "2026-12-09T10:00:00Z"),
        ];
        let collapsed = BTreeSet::from([parent_key(&linked_parent), parent_key("parent")]);
        let exact = rows(&threads, &collapsed, false, Some(&linked_kid));
        assert_eq!(flagged(&exact), vec![linked_parent.as_str()]);
        // The raw id selects nothing: the settled scoped kid stays
        // hidden and no collapsed row claims it as a descendant.
        let raw = rows(&threads, &collapsed, false, Some("kid"));
        assert!(!ids(&raw).iter().any(|&(id, _)| id == linked_kid));
        assert!(flagged(&raw).is_empty());
    }

    #[test]
    fn orphan_and_self_parent_render_as_roots() {
        let mut blank = thread("blank-parent", "2026-12-12T10:00:00Z");
        blank.meta = meta(Some("  "), false, false);
        let threads = vec![
            child("orphan", "missing", "2026-12-11T10:00:00Z"),
            child("selfish", "selfish", "2026-12-10T10:00:00Z"),
            blank,
        ];
        assert_eq!(
            ids(&rows(&threads, &BTreeSet::new(), false, None)),
            vec![("blank-parent", 0), ("orphan", 0), ("selfish", 0)]
        );
    }

    #[test]
    fn cycles_terminate_with_each_thread_once() {
        // Two-node cycle: the later member seeds the rows, the
        // back-edge is dropped by the visited set.
        let threads = vec![
            child("a", "b", "2026-12-10T10:00:00Z"),
            child("b", "a", "2026-12-11T10:00:00Z"),
        ];
        let pair = rows(&threads, &BTreeSet::new(), false, None);
        assert_eq!(ids(&pair), vec![("b", 0), ("a", 1)]);
        // Three-node cycle with a visible leaf under it.
        let threads = vec![
            child("x", "z", "2026-12-10T10:00:00Z"),
            child("y", "x", "2026-12-11T10:00:00Z"),
            child("z", "y", "2026-12-12T10:00:00Z"),
            child("leaf", "z", "2026-12-13T10:00:00Z"),
        ];
        let rows = rows(&threads, &BTreeSet::new(), false, None);
        let mut got = ids(&rows);
        got.sort();
        assert_eq!(got, vec![("leaf", 1), ("x", 1), ("y", 2), ("z", 0)]);
        assert_eq!(rows.len(), 4);
    }

    #[test]
    fn scoped_ids_nest_within_their_environment_only() {
        let primary = "env-primary";
        let linked_parent = tree::scoped(primary, "env-b", "parent");
        let child_key = tree::scoped(primary, "env-b", "kid");
        let threads = vec![
            thread_full(
                &linked_parent,
                "p1",
                "parent",
                "2026-12-10T10:00:00Z",
                false,
                ThreadMeta::default(),
            ),
            // Raw parent id on a linked child re-scopes to env-b.
            thread_full(
                &child_key,
                "p1",
                "kid",
                "2026-12-11T10:00:00Z",
                false,
                meta(Some("parent"), false, false),
            ),
            // A local parent with the raw id must not adopt env-b's kid.
            thread("parent", "2026-12-09T10:00:00Z"),
            // An already-scoped parent id matches exactly.
            thread_full(
                "local-kid",
                "p1",
                "local-kid",
                "2026-12-12T10:00:00Z",
                false,
                meta(Some(&linked_parent), false, false),
            ),
        ];
        let rows = rows(&threads, &BTreeSet::new(), false, None);
        assert_eq!(
            ids(&rows),
            vec![
                (linked_parent.as_str(), 0),
                (child_key.as_str(), 1),
                ("local-kid", 1),
                ("parent", 0),
            ]
        );
    }

    #[test]
    fn duplicate_thread_ids_emit_once_first_wins() {
        let threads = vec![
            thread("dup", "2026-12-10T10:00:00Z"),
            thread_full(
                "dup",
                "p1",
                "second copy",
                "2026-12-12T10:00:00Z",
                false,
                ThreadMeta::default(),
            ),
            thread("other", "2026-12-11T10:00:00Z"),
        ];
        let rows = rows(&threads, &BTreeSet::new(), false, None);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows.iter().filter(|r| r.thread.id == "dup").count(), 1);
    }

    fn project(id: &str, name: &str) -> Project {
        Project {
            id: id.to_string(),
            name: name.to_string(),
        }
    }

    #[test]
    fn groups_order_by_latest_activity_known_before_unknown() {
        let projects = vec![
            project("p-old", "Old"),
            project("p-new", "New"),
            project("p-empty", "Empty"),
        ];
        let threads = vec![
            thread_full(
                "t1",
                "p-old",
                "a",
                "2026-12-10T10:00:00Z",
                false,
                ThreadMeta::default(),
            ),
            thread_full(
                "t2",
                "p-old",
                "b",
                "2026-12-12T10:00:00Z",
                false,
                ThreadMeta::default(),
            ),
            thread_full(
                "t3",
                "p-new",
                "c",
                "2026-12-11T10:00:00Z",
                false,
                ThreadMeta::default(),
            ),
            thread_full(
                "t4",
                "ghost",
                "d",
                "2026-12-13T10:00:00Z",
                false,
                ThreadMeta::default(),
            ),
            thread_full(
                "t5",
                "",
                "e",
                "2026-12-14T10:00:00Z",
                false,
                ThreadMeta::default(),
            ),
        ];
        let groups = groups(&projects, &threads);
        let order: Vec<&str> = groups.iter().map(|g| g.project.id.as_str()).collect();
        // Known by latest activity (p-old Dec 12, p-new Dec 11, empty
        // last known), then one trailing No project group holding both
        // the unknown-id thread and the empty-id thread, despite their
        // newer activity. The raw unknown id never becomes a name.
        assert_eq!(order, vec!["p-old", "p-new", "p-empty", ""]);
        assert_eq!(groups[3].project.name, "No project");
        let trailing: Vec<&str> = groups[3].threads.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(trailing, vec!["t5", "t4"], "threads latest first");
        assert!(
            !format!("{:?}", groups[3].project).contains("ghost"),
            "unknown project id must not be exposed"
        );
        let old_ids: Vec<&str> = groups[0].threads.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(old_ids, vec!["t2", "t1"], "threads latest first");
    }

    #[test]
    fn groups_order_parsed_activity_ties_and_empty_keep_input_order() {
        // Input order is deliberately anti-alphabetical: equal parsed
        // activity (both 10:00Z below) and empty folders must keep it,
        // with no name tie-break.
        let projects = vec![
            project("p-empty-z", "Zulu empty"),
            project("p-tie-z", "Zulu tie"),
            project("p-newest", "Mid newest"),
            project("p-tie-a", "Alpha tie"),
            project("p-empty-a", "Alpha empty"),
            project("p-synth", "Synthetic child"),
        ];
        let synth_child = thread_full(
            "t-synth",
            "p-synth",
            "t-synth",
            // Non-ISO synthetic stamp: no activity parses (web falls
            // back to `updatedAt` only, never creation), so this
            // folder sorts below valid activity but above empty.
            "synthetic",
            false,
            ThreadMeta::default(),
        );
        let threads = vec![
            // 10:00Z in offset form; raw text sorts after 11:00Z.
            thread_full(
                "t-tie-z",
                "p-tie-z",
                "t-tie-z",
                "2026-12-10T12:00:00+02:00",
                false,
                ThreadMeta::default(),
            ),
            thread_full(
                "t-newest",
                "p-newest",
                "t-newest",
                "2026-12-10T11:00:00Z",
                false,
                ThreadMeta::default(),
            ),
            thread_full(
                "t-tie-a",
                "p-tie-a",
                "t-tie-a",
                "2026-12-10T10:00:00Z",
                false,
                ThreadMeta::default(),
            ),
            synth_child,
            // Newest of all, but the trailing No project group stays last.
            thread_full(
                "t-noproj",
                "ghost",
                "t-noproj",
                "2026-12-13T10:00:00Z",
                false,
                ThreadMeta::default(),
            ),
        ];
        let groups = groups(&projects, &threads);
        let order: Vec<&str> = groups.iter().map(|g| g.project.id.as_str()).collect();
        assert_eq!(
            order,
            vec![
                "p-newest", "p-tie-z", "p-tie-a", "p-synth", "p-empty-z", "p-empty-a", ""
            ]
        );
    }

    #[test]
    fn groups_keep_first_duplicate_project_and_thread() {
        let projects = vec![project("p1", "First"), project("p1", "Second")];
        let threads = vec![
            thread_full(
                "t1",
                "p1",
                "first copy",
                "2026-12-10T10:00:00Z",
                false,
                ThreadMeta::default(),
            ),
            thread_full(
                "t1",
                "p1",
                "second copy",
                "2026-12-12T10:00:00Z",
                false,
                ThreadMeta::default(),
            ),
        ];
        let groups = groups(&projects, &threads);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].project.name, "First");
        assert_eq!(groups[0].threads.len(), 1);
        assert_eq!(groups[0].threads[0].title, "first copy");
    }
}
