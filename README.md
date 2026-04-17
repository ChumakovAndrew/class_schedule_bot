# Class Schedule Bot

A Telegram bot for retrieving class schedules for KNUiT students. The project scrapes data from the university website, caches schedules in SQLite, and lets students quickly get up-to-date schedules via the bot.

## Key Features

- Automatic retrieval of faculties, courses, groups, and students from the website
- Schedule lookup for a specific student
- Schedule caching in SQLite
- Legacy JSON migration to SQLite on first run
- Telegram inline buttons for selection and fast schedule access

## Technologies Used

- Node.js (ES Modules)
- `axios` for HTTP requests
- `cheerio` for HTML parsing
- `better-sqlite3` for local database storage
- Telegram Bot API via standard POST requests

## Project Structure

- `bot.js` — main Telegram bot logic
- `utils/knutdClient.js` — integration with the KNUiT site: faculties, groups, students, and schedule retrieval
- `utils/parsers/parsers.js` — HTML parsers for select lists and the schedule table
- `utils/storage/sqliteStore.js` — local storage of user settings and schedule cache
- `data/` — filesystem storage for SQLite and legacy JSON files

## Installation

1. Clone the repository

```bash
git clone <url> class_schedule_bot
cd class_schedule_bot
```

2. Install dependencies

```bash
npm install
```

3. Create a `.env` file in the project root and add your bot token

```env
BOT_TOKEN=123456789:ABCdefGhIJKlmNoPQRstuVwxyz
```

## Running the Bot

```bash
npm run start
```

or

```bash
npm run bot
```

## Bot Setup Flow

After startup, the bot waits for messages from Telegram. The user can:

- press the `Розклад` button to get the current schedule
- press the `Перереєстрація` button to update faculty, course, group, or student

On first registration, the bot asks the user to:

1. choose a faculty
2. choose a course
3. choose a group
4. choose a student

After that, the complete user settings are saved in the local database.

## Cache Behavior

The bot stores the last fetched schedule in SQLite using the combination of:

- faculty
- course
- group
- student

If data already exists, the bot can use the cache for a faster response. The site is queried again when the cache is missing or when a refresh occurs.

## Data Migration

On first run, the project automatically migrates legacy files:

- `data/user-settings.json` → `users` table
- `data/schedule-cache.json` → `schedule_cache` table

This preserves existing settings and schedule cache without manual migration.

## Data Files

- `data/bot.sqlite` — main SQLite database
- `data/user-settings.json` — legacy settings file (used for migration)
- `data/schedule-cache.json` — legacy schedule cache file (used for migration)

## Environment Configuration

If you do not want to use a `.env` file, you can run the bot like this:

```bash
BOT_TOKEN=123456789:ABCdefGhIJKlmNoPQRstuVwxyz npm run bot
```

## Deployment

This bot is deployed on Railway. Use Railway to manage environment variables and service uptime in production.

## Syntax Check

```bash
npm test
```

This command checks the syntax of the main JavaScript files without running the bot.

## Potential Improvements

- add Telegram API error handling
- add extended logging and monitoring
- support scheduled automatic cache refresh
- add multi-language interface support

## Contact

Add author information or contact details here if needed.
