Support staff want a quick way to log a ticket. Add `POST /tickets/triage` to the API.

- Signed-in users only.
- Body: `title` (required; surrounding spaces removed; 3 to 120 characters after that),
  `priority` (`low`, `normal` or `urgent`; `normal` when not given) and `hours` (optional
  whole number from 1 to 40).
- It creates the ticket with a new id and answers 201 with the stored ticket.
- Bad input gets a validation error and never reaches the database.
