---
title: Reach and generic interaction
tags: [interaction, reach, entities, blocks]
lang: en
source: voxmind-curated
license: CC-BY-4.0
---

## Reach distance

In ordinary survival mode, entity attacks and interactions generally require roughly 3 blocks of reach, while block mining and interaction generally allow about 4 to 5 blocks. The exact test depends on the player's viewpoint, the target hitbox, the action, game mode, and server plugins, so live execution validation is authoritative.

## Distance is not a route

An out-of-range result only says that the current action cannot be completed directly. Approaching, choosing another target, using a ranged ability, waiting, or abandoning the attempt may all be reasonable. The executor reports the observed and allowed distances, and the agent chooses what follows.

## Visibility and target state

Many interactions also require the target to remain loaded, present, and reachable from the current viewpoint. Occlusion, movement, chunk unloading, or entity death can invalidate an otherwise reasonable action. Feedback should distinguish a missing target, range failure, and lower-level rejection instead of inventing success.
