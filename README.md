# Assassin

A phone companion for playing Assassin at a party. Everyone gets a secret target and a secret task. Get your target to do the task and you inherit theirs. Last one alive wins.

You can close the app, lose signal or lock your phone for hours without losing your place.

## Deploying to Render

The game needs a Postgres database. Without one it still runs, but games are lost whenever the server restarts or sleeps, and the host sees a warning in the lobby.

**Everything at once:** in Render choose New > Blueprint and pick this repo. `render.yaml` creates the web service and a free database, already connected.

**By hand:**
1. New > Postgres. Create it, then copy its **Internal Database URL**.
2. New > Web Service, pick this repo, build command `npm install`, start command `npm start`.
3. Under Environment, add `DATABASE_URL` with the URL you copied. The service must be in the same region as the database.

To check it worked, open `/healthz` on your site. It should say `"database":true`.

Render's free databases expire 30 days after they're created. When that happens, create a new one and update `DATABASE_URL`, or use any other Postgres host. Games are only kept for 30 days anyway.

## Running it on a computer

```
npm install
npm start     # http://localhost:3000, saves to ./data
npm test
```

Set `TEST_DATABASE_URL` to run the end-to-end test against Postgres.

## Rules

- **Ring:** all living players form one loop of hunter and target.
- **Kills:** the victim shows a 4-digit death code and the killer enters it. The killer takes over the victim's target and task, and gets one free task swap.
- **Task swap:** one per player every 30 minutes. Unused swaps don't add up.
- **Stalemate reshuffle:** if nobody dies for 45 minutes, everyone alive gets a new target and task, with a 5-minute warning. Off once 3 are left.
- **Leaving:** whoever was hunting them takes over their target and task. Nobody gets the kill.
- **Mistakes:** an eliminated player can ask the host to undo it.
- **Winning:** last one alive. With a time limit, most kills wins and ties go to the living.
- **Secrecy:** deaths only change the "still alive" count, unless the host turns on names.

The host can change the timings, time limit and death announcements in the lobby.

## Testing on your own

Choose **Host a new game**, then **Test on my own with bots**. This opens a lobby with 5 bots and debug mode on. (You can also turn debug mode on in any lobby you host.)

- **Play as anyone:** tap a name at the bottom to use that bot's phone. You see exactly what they would, and can hold their cards, enter kills, swap tasks, dispute a kill or leave.
- **Tools:** skip time by 1, 5 or 30 minutes, force a reshuffle, see the whole ring with every death code, or make any kill instantly.

Only the host can do this, and only for bots. If real players join a debug game, their lobby warns them that the host can see every target.

## Files

- `tasks.txt`: the task bank, one per line. Edit it on GitHub to add your own.
- `game.js`: the rules. Decides what each phone is allowed to know.
- `store.js`: saving to Postgres, or to files when running locally.
- `server.js`: web server and live updates.
- `public/`: the phone app. `sw.js` makes it open with no signal.
- `public/*.woff2`: Doto, Sometype Mono and Jersey 10, all under the SIL Open Font License. Bundled so the game looks right offline.
- `test/`: rules checks and an end-to-end test that crashes the server mid-game.

## If the host's phone dies

The host picks a 4-digit PIN when creating the game. On another phone (in a private tab if its owner is playing), choose **I was already in a game**, then enter the game code (it's in every player's menu) and the PIN. Five wrong PINs lock this for 10 minutes. A new host can set their own PIN from the menu.

## When the server is asleep

Render's free servers sleep after 15 quiet minutes and take about a minute to wake. Players with a target keep their screen, with a small strip on top. Everyone else sees a ring that fills while they wait. A phone opening the game for the very first time still gets Render's own loading page, because the app isn't stored on it yet.

## Late and offline kills

Kills entered offline are saved on the phone and sent later with the time they happened. If B got C at 9:00 and A got B at 9:05, but A's arrives first, B still gets credit for C and A moves on to C's target. Kills made before a reshuffle still count after it.
