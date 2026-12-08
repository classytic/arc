Admins need to archive a project from the API.

- Archiving marks the project as archived; it does not delete it.
- Only admins can do it.
- It takes no options: a request that sends any extra fields must be rejected with a
  validation error instead of being ignored.
