# Review the changes of two agents

In a branch's detail, open **Agent review**, pick another worktree of the same repository and click **Compare**. Ramify takes a local snapshot against the repository's base. It includes committed and uncommitted changes and new files that are not ignored. A rename counts under both its old and its new path. If one branch inherited a change from the other, it can also show up against the base. The list points out paths to review, not Git conflicts.

In the desktop app and VS Code/Cursor, **Check GitHub Actions** shows the latest runs GitHub attributes to the exact local commit of each branch. It needs `gh` already signed in and a GitHub remote at `origin`. It does not assume a run passed when it is missing, and it does not cover uncommitted changes. If the host cannot read CI, the local overlaps are still available. It does not query other providers or start workflows.

To check a change made after opening the view, click **Refresh comparison**. The view does not merge or change Git state.
