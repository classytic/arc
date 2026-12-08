The coupon API (`src/resources.ts`) has no tests. Add a test suite under `tests/` that uses
arc's `createTestApp` and pins down who can do what:

- any signed-in user can list coupons;
- only admins can create a coupon; other signed-in users get 403 and signed-out callers 401;
- a coupon an admin creates shows up in the list.

`npx vitest run tests` must pass. Do not change the API itself.
