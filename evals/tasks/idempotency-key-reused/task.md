Last night's billing run (`src/billing/run.ts`) stopped halfway with:

```
Error: charging inv-1002 failed: 422 {"code":"arc.idempotency_key_reused","message":"Idempotency key 'charge-cus-7' was already used for a different request body. Use a new key for a new request.","status":422}
```

inv-1002 belongs to a customer who had two open invoices. Fix it so every open invoice
gets charged. The run is retried as a whole after a crash, and a retry must never charge
an invoice twice.
