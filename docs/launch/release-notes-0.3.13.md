# Braid 0.3.13 release notes

## Storage: a lane's latched process exits 75, not 1

- In 0.3.12, a lane's Braid (`BRAID_EXIT_ON_STORAGE_FAILURE=1`) printed its
  storage-failure line on a latch. A write the latched journal had already queued
  could then reject with no handler, and Node ended the process with exit code 1. The
  lane's launcher read that as a crash and restarted Braid.
- Now, on a latch, the process sets exit code 75 at once and treats later rejections
  as the failure already recorded. If closing hangs, it exits 75 after 30 seconds.
  The entry point keeps 75 when closing throws.
- A person's session (without the variable) is unchanged: it keeps the read-only view.
