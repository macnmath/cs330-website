# The Lord of the Rings Spoiler-Free Wiki

A wiki for readers of *The Hobbit* and *The Lord of the Rings* who want to look up characters and objects without reading ahead. Readers can search and browse immediately, or answer a short quiz to see details through the chapters they’ve finished.

## Where the project stands

- [`index.html`](index.html) opens the wiki shell with a main page, title and article search, an article directory, a reading progress panel, and a wikitext editor.
- The wiki starts with an empty article list. [`data.json`](data.json) contains draft material for a future release and is outside the wiki’s article list.

## Run the wiki

From the project folder, run `python3 server.py`, then open [the local wiki](http://127.0.0.1:8000). The server uses Python’s standard library and accepts connections from this computer.

Sign in, select your username in the top bar, and turn on **Editor**. Then select **Create page** to start an article or **Edit** to edit the page you’re reading. The editor supports headings (`== Heading ==`), bold (`'''bold'''`), italics (`''italic''`), bullet and numbered lists (`* item` and `# item`), and internal links (`[[Page title|link text]]`). **Show preview** renders your changes before saving.

Editors can select **Delete article** on an existing article’s **Edit** page. The Main page is permanent and can be edited. Select **Delete account** on your account page and enter your current password to remove your account and saved reading progress. Account deletion leaves wiki articles in place. Both actions require confirmation.

Saved pages live in the server’s `wiki.sqlite3` database and survive closing the browser or restarting the server. If you saved pages in the earlier version, open the wiki on the same browser and URL. Use **Import browser edits** when it appears to copy those pages into the database. The import skips titles already in the database.

The reading quiz starts with *The Hobbit* and offers a chapter slider for books you’ve started. Use **Log in** to the right of search to open the sign-in page. You can also create an account there. The session cookie keeps you signed in for 30 days or until you log out. The browser stores guest answers in a cookie. When you sign in to an account that has never saved quiz progress, the wiki imports those answers and clears the guest copy after saving. **Restart quiz** clears the current answers and takes you back to the first question.

### Set reading visibility

In **Edit**, set **Start showing at** for the page and optionally **Stop showing at**. A page appears when the reader finishes its start chapter and disappears when they finish its stop chapter. **Before any reading** lets the page appear for everyone. Milestones use progress from the selected book, so skipping a book in the quiz leaves its chapter milestones unmet.

Use **Paragraph visibility** below the editor to apply the same rules to individual paragraphs, headings, and lists within the page. Leave a blank line between paragraphs to give them separate rules. The editor puts visibility rules in wikitext comments immediately above the corresponding content. **Show preview** uses your current quiz answers. To edit a page outside your reading progress, open **All pages** and select **Edit all pages**.

Readers can use **Show me everything** below the quiz to reveal all articles and paragraphs after confirming the spoiler warning. **Show me everything on this page** reveals paragraphs in that article only. **Show all pages** reveals hidden titles in the **All pages** directory. Turn off the switch or select **Restore spoiler filters** to reinstate the filters. These overrides reset when you reload the wiki.

On a spoiler-blocked article, **Show me anyway** opens that article after the same warning. Its paragraph-level filters still follow your reading progress.

Select **Don’t warn me again** and then **Proceed anyway** to skip future spoiler warnings in this browser. **Restore spoiler warnings** below the quiz brings them back.

## Build plan

### 1. Prepare the starter articles

- Keep Bilbo Baggins and Bilbo’s Ring. Add an article for the One Ring and a Gandalf article with a safe display name for early readers. Treat Bilbo’s Ring and the One Ring as separate reader-facing entries so a link between them can be unlocked at the appropriate point.
- Define stable IDs for *The Hobbit* and each *Lord of the Rings* volume. Give each chapter a consistent position within its volume, including where printed chapter numbering restarts.
- Normalize the existing `book_spoiled` and `chapter_spoils` fields and the `spoiled` array into one list of `{ book, chapter }` requirements. Use an explicit empty list for reviewed, universally safe content. Add optional topic tags and stable IDs for paragraphs, alternate text, and links.
- Review titles, headings, paragraphs, aliases, and link labels against the books. Record source chapters as editorial references. Validate chapter references and alternate IDs, and fix link mismatches such as `the-one-ring` versus `one-ring`.

### 2. Build the wiki shell and progress quiz

- Put search at the top, the collapsible reading quiz on the left, and the article on the right.
- The quiz asks about *The Hobbit* first and advances through the *Lord of the Rings* volumes when the reader answers **Yes**. **Started** reveals a chapter slider. **No** or an answer for the final volume completes the quiz.
- Treat unanswered questions as zero completed chapters. Let readers browse immediately and show a small notice that answering the quiz unlocks more details. Save answers locally, update the current article and search results immediately, and reapply filters when progress moves backward.

### 3. Apply spoiler rules to articles and links

- Create one visibility check that compares reading progress with every chapter requirement on a piece of content. A paragraph with requirements in two books needs both to be met.
- Render the most detailed eligible version of each paragraph. If none is eligible, omit it or use a neutral **Reveal spoiler** control where the gap would be confusing. Keep locked text out of page markup and screen-reader labels until it is revealed.
- Apply the same rules to headings, aliases, and link labels and destinations. Use a safe link target when one exists. Otherwise, render safe plain text or an opt-in link with a neutral label. Apply the rules on direct article URLs as well.
- Use Bilbo’s ring-discovery paragraph as the first end-to-end example. After *The Hobbit* chapter 5, show the alternate that links to Bilbo’s Ring. Once the reader also reaches the tagged *Fellowship* chapter, show the full version and its link to the One Ring.

### 4. Connect spoiler-aware search

- Search visible titles and article text. Ignore common words, prioritize titles that match a majority of the remaining search terms, then rank other articles by how often those terms occur in visible text.
- Autocomplete suggests visible articles and shows when each one first becomes available. Full search shows an excerpt with matching words in bold when it finds a match in visible article text.
- Refresh matches when the quiz changes. Keep locked terms out of autocomplete, result counts, and snippets by filtering before matching. Use reviewed keywords to catch potential leaks during authoring.

### 5. Add reader-controlled reveals

- Let readers opt into a single hidden block or link. Keep that reveal local to the item and leave quiz answers as entered.
- Add an article-level **Reveal all spoilers** button with an explicit spoiler confirmation, plus a way to restore filtering.
- Add **Show everything I can safely read** for readers who want all eligible details expanded at once. Keep chapter requirements in effect.

### 6. Verify the first release

- Open the local wiki using the instructions above.
- Test with no answers, partial progress, completed books, and progress reduced after a reload. Check that the expected version of Bilbo’s paragraph appears at each chapter boundary and that alternate paragraphs never appear twice.
- Try an exact locked term in search, a direct link to a gated article, and navigation through a revealed link. Check for leaks in the page title, search results, headings, and accessible labels.
- Run a short usability test. Ask a reader to look up Bilbo without taking the quiz, set their chapter progress, and reveal one spoiler intentionally. Use any confusing labels, surprising reveals, or friction in the quiz to guide the final fixes.
