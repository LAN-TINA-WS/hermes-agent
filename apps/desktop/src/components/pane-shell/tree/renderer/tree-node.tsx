import { createContext, useContext } from 'react'

import type { LayoutNode } from '../model'

import { TreeGroup } from './tree-group'
import { TreeSplit } from './tree-split'

/** True while an ancestor split wrapper is animating a pull-collapse exit.
 *  Lets nested splits freeze their visible children and lets nested `TreeGroup`s
 *  keep their last active pane mounted inside the shrinking/fading container
 *  instead of blanking out on frame 0 when panes also enter `$hiddenTreePanes`. */
export const TreeLeavingContext = createContext(false)

/** True while an ancestor split wrapper is animating a push-expand enter, so
 *  nested splits skip redundant inner axis animations and slide as one unit. */
export const TreeEnteringContext = createContext(false)

export function useTreeLeaving(): boolean {
  return useContext(TreeLeavingContext)
}

export function useTreeEntering(): boolean {
  return useContext(TreeEnteringContext)
}

/** Dispatch a layout node to its renderer — the split/group recursion point.
 *  `root` marks the tree's top split (side collapse applies only there).
 *  `rootRow` marks the row split that owns the side columns — usually the root
 *  itself, but in a column-root layout (Terminal deck, Quad) it's the row
 *  child holding sessions/workspace/files. Side collapse (⌘B/⌘J) applies here.
 *  `parentAxis` is the containing split's orientation — a group collapses
 *  ALONG that axis, so it picks the minimized form (row → vertical rail,
 *  column → horizontal header). `railSide` is which half of that row the
 *  child sits in — the rail's divider stroke faces the content side. */
export function TreeNode({
  entering,
  leaving,
  node,
  parentAxis,
  railSide,
  root,
  rootRow
}: {
  entering?: boolean
  leaving?: boolean
  node: LayoutNode
  parentAxis?: 'column' | 'row'
  railSide?: 'left' | 'right'
  root?: boolean
  rootRow?: boolean
}) {
  const parentLeaving = useContext(TreeLeavingContext)
  const parentEntering = useContext(TreeEnteringContext)
  const effectiveLeaving = Boolean(leaving || parentLeaving)
  const effectiveEntering = Boolean(entering || parentEntering)

  const content =
    node.type === 'split' ? (
      <TreeSplit node={node} root={root} rootRow={rootRow} />
    ) : (
      <TreeGroup leaving={effectiveLeaving} node={node} parentAxis={parentAxis} railSide={railSide} />
    )

  return (
    <TreeEnteringContext.Provider value={effectiveEntering}>
      <TreeLeavingContext.Provider value={effectiveLeaving}>{content}</TreeLeavingContext.Provider>
    </TreeEnteringContext.Provider>
  )
}
