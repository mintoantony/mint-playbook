---
name: clean-code
description: Keeps playbook code clean - pragmatic Clean Code principles and SOLID, applied with judgment. Builders use it to write and tidy their task's code inside owns before the final proof; reviewers use it to report clean-code and SOLID findings on a diff. Also usable on its own to review or refactor existing code, modules or feature flows.
---

# Clean Code

Make the code easier to understand and safer to change while preserving its established behaviour. Apply the book's principles and SOLID with language and repository judgment. Each change needs an observed problem, a concrete benefit, and proportionate verification. Leaving good code alone is a valid outcome.

Adapted for mint-playbook from the clean-code skill (see [source-notes.md](references/source-notes.md)). Playbook additions: the three modes below, the scope rules for builders, and [solid.md](references/solid.md).

## Required for every implementation and review

- **UX.** Verify the one-time project theme approval after the initial frontend spec. Reuse that theme across features. Require explicit manual mockup approval from the project owner before any UX implementation, including changes to existing screens or flows. Verify the exact revision, scope and decision evidence. If missing or changed, stop and request approval.
- **Minimal comments.** Default to no comments. Use precise names and small functions. Omit file banners, change histories, task IDs, routine summaries and comments that restate the code. Keep required notices, directives and API documentation. Add one short explanation only when a constraint, safety risk or reason would otherwise be easy to miss. Keep longer explanations in project docs or the PR. Leave unrelated code alone.
- **Vendor guidance.** Identify the installed or target version from the project. For each technology decision, verify the recommended approach against official vendor documentation for that version and platform. Use the supported API and defaults. Avoid deprecated patterns and unofficial workarounds. Record the source link and version in the plan or handoff, outside the code. If access is unavailable, use matching official local docs or ask the coordinator to verify. If guidance is silent, say so and follow established project conventions. If it conflicts with an approved requirement, flag the conflict before proceeding.
- **SOLID and DRY.** Apply all five [SOLID principles](references/solid.md). Give each unit one reason to change, keep extensions isolated, preserve substitutability, expose small client-specific interfaces and keep business logic independent of infrastructure. Give each business rule one authoritative implementation. Reuse existing logic before creating a new abstraction. Similar syntax alone does not establish shared knowledge.
- Before proof and during review, check the diff against all three rules. Remove redundant new comments, identify duplicated policy and SOLID violations, and verify version-specific recommendations. Report any unresolved deviation with its location and practical effect.

## Modes

| Mode | Who | Scope | Action |
| --- | --- | --- | --- |
| **build** | a builder, during its task | the task's own changes, inside `owns` (and its own lines in `shared`) | write clean code from the start; before the final proof, read your diff and fix what this skill finds |
| **review** | the reviewer agent, on the feature diff | the diff and the code it touches | report findings; never edit |
| **standalone** | anyone invoking the skill directly | the snippet, file, module or feature named | review-only requests report; clean-up requests implement and verify |

### Build mode rules (playbook)

- Stay inside your task. Hooks deny writes outside `owns` and `shared`; never work around them. A clean-up that needs another file is a finding for your report ("Clean-code follow-ups"), not a reason to stop or to widen the task.
- Never change behaviour the spec does not ask for, a public contract, or a test to make a refactor pass. Locked tests (bugfix tasks) stay as they are.
- Refactor only after the tests for your task pass, in small steps, re-running the proof after each step. The final proof must run after your last edit.
- Prefer clean code written right the first time over a big clean-up pass at the end. Do not refactor untouched pre-existing code just because you can see it; note it as a follow-up instead.

### Review mode rules (playbook)

- Judge the diff, and the existing code only where the diff makes it worse or depends on it.
- **Important** only when the problem is a real change hazard or correctness risk: duplicated policy that will drift, a responsibility split that forces callers to know internals, a hidden side effect, a swallowed error, a dependency that makes the code untestable, a SOLID violation that the feature's own requirements will hit. Everything else is a Nit.
- Each finding names the location, the principle (book chapter or SOLID letter), the concrete cost, and the smallest remedy.

## Choose the scope and action

- For an explicit review or audit, inspect and report findings without editing. For requests to clean up, refactor, or improve, implement useful changes and verify them. Respect narrower user constraints.
- Target the supplied snippet, file, module, or feature. If no target is given, inspect the current task/diff and repository context; ask only when there is no defensible target. Do not interpret a vague request as authorization to rewrite the repository.
- Read repository instructions and conventions (`CLAUDE.md`, `REVIEW.md`, the policy skills), inspect the working tree, and preserve unrelated work. Exclude generated, vendored, and minified files unless they are the explicit target; change their source instead when appropriate.
- This skill authorizes no publishing, PR creation, or merge by itself.

## Understand before changing

Use the repository's parser, compiler, language server, AST tooling, or symbol search when available. Start file and text discovery with `rg` or Grep; text matches identify candidates, not proof of semantics or dead code. Do not install a new analysis stack unless it materially helps. Read actual definitions, call sites, and tests.

Adjust the inspection to the target:

| Target | Inspect | Preserve |
| --- | --- | --- |
| Snippet/function | Inputs, outputs, branches, state changes, direct callers, examples/tests | Values, mutation, exceptions, ordering, short-circuit and evaluation behaviour |
| Module/package | Exports, callers, ownership of state, dependency direction, external integrations | Public API, import paths, data shapes, initialization and resource lifetimes |
| Feature | Trace a real entry point through validation, business rules, persistence/integrations, response/UI, and tests | User-visible results, authorization, transactions, failure paths, compatibility |

A feature is a flow across files, not merely the directory with its name. Follow only relevant paths. Distinguish confirmed relationships from unresolved dynamic dispatch, framework registration, or unavailable dependencies. With an isolated snippet, state which caller assumptions cannot be verified.

Establish existing validation and run a useful baseline before a substantial refactor. Separate pre-existing failures from introduced failures. If coverage is weak for a risky change, add focused characterization tests for externally observable behaviour first. Do not codify an apparent bug as desired behaviour: distinguish observed behaviour from the intended contract and report the discrepancy.

## Diagnose and select improvements

Read [patterns.md](references/patterns.md) for evidence, remedies, and counterexamples, and [solid.md](references/solid.md) for the SOLID principles with the same evidence-first judgment. Read [verification.md](references/verification.md) when selecting checks for state, boundaries, asynchronous work, or feature flows. Consult [source-notes.md](references/source-notes.md) when explaining the book's basis or its adaptations. [worked-example.md](references/worked-example.md) demonstrates a small behaviour-preserving refactor.

For each candidate identify:

1. The concrete location and observed pattern.
2. The comprehension burden, change coupling, failure risk, or testing difficulty it creates.
3. The smallest useful remedy and any contract it could affect.
4. The evidence that will demonstrate preservation or the explicitly requested correction.

Prioritize correctness risk exposed by the review, then repeated change hazards and substantial readability improvements. Label a discovered defect separately from a refactor. Fix defects only within the authorized scope and with evidence for intended behaviour; otherwise report them. Do not silently invent product rules.

Use function length, parameter counts, nesting, fan-out, and coverage as clues, never mandatory targets or a cleanliness score. Avoid blanket rules: tiny functions, exceptions everywhere, no nulls, one assertion per test, universal interfaces, an interface per class, and polymorphism for every branch.

## Refactor in small verified steps

- Change one coherent responsibility or rule at a time. Prefer local naming/control-flow improvements before introducing a new abstraction. Extract a function or module when its name and boundary remove knowledge a caller previously needed.
- Consolidate duplicated knowledge that should change together. Keep coincidentally similar code separate when its business reasons differ. Retain simple data structures and idiomatic functional, procedural, or component code where they fit.
- Preserve public signatures, serialized fields, framework hooks, persistence semantics, error contracts, side effects, transaction boundaries, and async ordering unless the requested task includes a change. Internal renames still require checking imports, reflection, fixtures, and registrations.
- Keep dependencies explicit; never move parameters into mutable shared state merely to reduce arity. Keep required rationale, legal notices, and operational warnings when editing comments.
- Use the existing formatter and language idioms on affected code. Avoid unrelated formatting churn, dependency upgrades, framework migrations, speculative extension points, and new dependencies for aesthetic cleanup.
- Run focused verification after each meaningful structural step (in build mode: the task's proof). If behaviour changes unexpectedly, repair or revert your step before continuing. When evidence is insufficient, limit the change to what can be established and report the remaining gap.

## Final pass and report

Read the complete resulting diff and trace the affected callers/feature path again. Check that the change reduces the stated problem without adding disproportionate indirection, wider interfaces, or hidden state. Remove your abandoned scaffolding. Run the relevant existing tests and required repository checks; broaden verification when the affected dependency surface warrants it.

- **Build mode:** in your task report, add a "Clean code" line (what you tidied, or "nothing worth changing") and a "Clean-code follow-ups" list for problems outside your task, with file and principle.
- **Review mode:** findings in the reviewer's report format, ordered by impact.
- **Standalone:** for an implementation, report the main changes with file links, why they help, checks actually run and results, and material remaining risks or deferred findings. For a review, lead with actionable findings ordered by impact, with locations, evidence, and proposed remedies; say when no worthwhile issues were found.

Do not claim behaviour preservation based only on parsing, lint, compilation, or passing tests of unrelated paths.
