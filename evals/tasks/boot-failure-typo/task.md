The API won't start since the last change. This is what it prints:

```
defineResource('product'): config keys arc does not read (1 problem):
  - [config-unknown-key] resource 'product': unknown key `maxLimt`
    fix: did you mean `maxLimit`?
    docs: node_modules/@classytic/arc/dist/agent-docs/errors.md#config-unknown-key
```

Get it booting again without changing what the catalog API does.
