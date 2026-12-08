Add articles to the API (the `articles` table and repository already exist in `src/db.ts`).

- Anyone can list and read articles.
- Only admins can create, edit or delete them.
- Deleting an article must not erase it: it disappears from the API but stays in the
  database, and an admin can bring it back.
