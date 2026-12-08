After upgrading arc, the API logs this at startup:

```
[arc:deprecated] `disabledRoutes` is deprecated and will be removed in the next minor. Use the `crud` allow-list: `disabledRoutes: ['delete']` becomes `crud: { list: true, get: true, create: true, update: true }` (first seen on resource 'brand').
```

Move the code off the deprecated option before the next upgrade removes it. The API must
behave exactly as it does today.
