# Initial architecture

The first implementation is organized around one dependable publishing loop:

```text
Web app → API route → application service → provider adapter → social platform
                                      ↑
                             publishing worker
```

## Responsibility boundaries

- `packages/domain`: framework-independent types and state rules
- `packages/integrations`: official-provider adapters and capability checks
- `server/services`: use cases such as creating posts and publishing destinations
- `server/api`: authenticated HTTP routes and request validation
- `apps/worker`: scheduled job execution and retries
- `apps/web`: user-facing dashboard and composer

## First implementation milestone

Implement an in-memory repository and a fake provider adapter so the end-to-end publishing state machine can be tested without real social credentials. After that, add persistent storage and one real OAuth integration.
