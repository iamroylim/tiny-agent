---
name: fix-js
description: Repair a small self-contained JavaScript function using a failing example and an independent regression check.
---

1. Read the file. Identify a concrete input and its expected output.
2. With check_js, run an expression against the current file to reproduce the defect.
3. Propose one exact edit. If permission is denied, stop and explain the proposed change.
4. Run check_js again with the original input and one edge case. Report the observed values or failures.
5. Use only synchronous ECMAScript. The checker provides no Node.js modules or file access.
