# Attribution

The bounded verify/edit/verify workflow is adapted from Agystack's loop skill and protocol at https://github.com/jtaroreh/agystack/tree/d1a0466e0fd8700bfffd214fa821d4b4b45c0337/skills/loop (reviewed 2026-10-05).

Original pstack author: Lauren Tan. Antigravity port: Joel Taroreh. Their original copyright notices and complete MIT license are preserved in AGYSTACK-LICENSE.txt.

Orvlet adapts the workflow to the current assistant's existing foreground tools and permissions. Antigravity-specific scheduling and scratch state are replaced by a bounded current conversation; the app uses its existing LocalHost task loop. No upstream executable, hook, cloud dispatcher, dependency installer or permission override is bundled. These changes are maintained by Orvlet contributors under the repository's Apache-2.0 license.
