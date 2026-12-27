# screen-bridge

Mirrors any Mac app window, or a whole screen, into a local web page. A browser agent opens the page and works the app through it: it sees the picture, clicks on it and types into it. So any agent that can use a browser can use the whole computer.

macOS 14 or later, Node 20 or later, and Apple's command line tools (`xcode-select --install`). No npm dependencies.

## Use

```sh
npx github:madhavsharma-alt/computer-use --app Notes
```

Or clone it, and run `npm link` once to get a `screen-bridge` command:

```sh
screen-bridge --app Notes       # one app's windows
screen-bridge --screen main     # the whole screen
screen-bridge --list            # what is open, with IDs
screen-bridge --window 12345    # one exact window
screen-bridge                   # choose in the page
```

It prints a link. Tell the agent: "Open this link. It is a live view of a Mac app. Click and type on the picture as if it were the app."

The first run builds a small native helper. macOS then needs **Screen Recording** and **Accessibility** switched on for your terminal, in System Settings > Privacy & Security.

## Good to know

- It moves the real mouse and brings the target to the front, so it competes with you if you use the Mac at the same time.
- Before each click or key it checks that the chosen window will receive it. If something is in the way, the page shows an error and nothing is sent.
- `--app` and `--window` limit what an agent can reach. `--screen` and no option do not: the agent can use anything you are logged in to.
- The link holds a one-time key and only works on this Mac. Anyone who has it can control the target until you press Ctrl-C.
- Minimised windows cannot be captured. The page has a **Bring to front** button for them.
- For tooltips and submenus, tick **Send hover**.
- Control-Option-Tab moves keyboard focus out of the picture.

## HTTP API

The page uses these, and scripts can too. Send the part of the link after `#` as `Authorization: Bearer <key>`.

- `GET /targets`: windows and screens.
- `GET /frame?target=window:123`: a JPEG. `X-Region` gives the `x,y,width,height` it covers, in points relative to the target.
- `POST /input` with `{ "target": "window:123", "events": [{ "type": "click", "x": 10, "y": 20 }] }`. Types: `click`, `down`, `move`, `up`, `scroll`, `key`, `text`, `focus`.

## Tests

`npm test` checks the server. `npm run test:live` drives a real test app through Chrome, and takes over the mouse for about a minute.

The live tests need Google Chrome. They have only been run on one Apple silicon Mac with macOS 27 and a single display. Several displays and non-English keyboard layouts are untested.

## License

MIT
