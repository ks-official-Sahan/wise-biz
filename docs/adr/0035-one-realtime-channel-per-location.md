# 0035. One realtime channel per location

Status: Accepted
Date: 2026-12-12
Amends: ADR 0015 (realtime hints, channel names)

## Context

ADR 0015 named location channels `l:{locationId}:stock_branch`, one per location and dataset. Two more datasets are
now scoped by location: `counts` (open stock counts) and `transfers` (transfers on their way to a location). A stream
ticket carries at most 64 channels, so a branch with more than 21 locations lost whole datasets from its hints: the
list was cut in dataset order, and the till only learned of those changes from its slow poll.

The Redis message already names the dataset (`{"dataset": ...}`), and `apps/realtime` forwards `{channel, dataset}`
hints, so the dataset never needed to be part of the channel name.

## Decision

- Location channels are `l:{locationId}`, one per location, whatever the number of location-scoped datasets.
  Branch-independent channels stay `all:{dataset}`.
- A ticket lists every `all:{dataset}` channel first, then the branch's locations, capped at 64 as before. With today's 7
  tenant-wide datasets, a branch needs more than 57 locations before any are cut.
- `apps/realtime` coalesces pending hints per channel and dataset, so two datasets moving on one location channel in
  the same window both reach the terminal.

## Consequences

- Tickets for large branches are smaller, and adding a location-scoped dataset costs no channels.
- A terminal hears hints for every location-scoped dataset of its locations. It pulls only the datasets it syncs, so
  an unknown dataset in a hint is ignored.
- Old tickets expire within 120 s and old streams within 5 minutes, so the rename needs no migration.
