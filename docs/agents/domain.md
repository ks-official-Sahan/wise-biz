# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

This repo is **multi-context**: one shared glossary for the whole platform, plus one optional glossary per domain module.

## Before exploring, read these

- **`CONTEXT.md`** at the repo root: the shared glossary (tenant, branch, sale, batch, shift…) and naming rules. It plays the role the skills call the root `GLOSSARY.md`.
- **`GLOSSARY-MAP.md`** at the repo root: points at one `modules/<context>/GLOSSARY.md` per domain module. Read each one relevant to the topic.
- **`docs/adr/`**: system-wide decisions. Read ADRs that touch the area you're about to work in. Also check `modules/<context>/docs/adr/` for context-scoped decisions.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill (reached via `/grill-with-docs` and `/improve-codebase-architecture`) creates them lazily when terms or decisions actually get resolved.

## File structure

```
/
├── CONTEXT.md                         ← shared glossary
├── GLOSSARY-MAP.md                    ← index of per-context glossaries
├── docs/adr/                          ← system-wide decisions
└── modules/
    ├── orders/
    │   ├── GLOSSARY.md
    │   └── docs/adr/                  ← context-specific decisions
    └── payments/
        ├── GLOSSARY.md
        └── docs/adr/
```

A context is a domain module under `modules/`. `apps/*` and `packages/*` are not contexts: they use the vocabulary of the modules they serve.

A term used by more than one module belongs in `CONTEXT.md`. A term only one module uses belongs in that module's `GLOSSARY.md`.

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `CONTEXT.md` or the context's `GLOSSARY.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0007 (event-sourced orders), but worth reopening because…_

Never edit an existing ADR silently. A new decision gets a new ADR (see `AGENTS.md` / `CLAUDE.md`).
