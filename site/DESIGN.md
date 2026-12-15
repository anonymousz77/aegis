---
name: Aegis website
description: A deck of edge-notched cards that sorts credentials from everything that only looks like one
colors:
  card-green: "#8fd6a8"
  card-green-pale: "#d3f0dc"
  card-canary: "#f7d94f"
  card-salmon: "#f7977d"
  card-blue: "#9fc9ee"
  ink: "#0d3226"
  ink-soft: "#234a3c"
  steel: "#5d6f76"
  steel-light: "#c4d0d4"
  night-green: "#0f2b20"
  night-green-pale: "#22473a"
  night-canary: "#3d3511"
  night-salmon: "#6e2c1e"
  night-blue: "#14304a"
  night-ink: "#dcefe3"
  night-ink-soft: "#a9c9b6"
  night-sheet: "#08140f"
  data-high: "#cc4d3a"
  data-medium: "#bd9515"
  data-low: "#5a9be0"
typography:
  display:
    fontFamily: "League Gothic, Arial Narrow, sans-serif"
    fontSize: "clamp(3.5rem, 9.1vw, 8.5rem)"
    fontWeight: 400
    lineHeight: 0.92
    letterSpacing: "-0.005em"
  display-beside:
    fontFamily: "League Gothic, Arial Narrow, sans-serif"
    fontSize: "clamp(3.5rem, 6.4vw, 7rem)"
    fontWeight: 400
    lineHeight: 0.92
  headline:
    fontFamily: "League Gothic, Arial Narrow, sans-serif"
    fontSize: "clamp(2.75rem, 6vw, 5.25rem)"
    fontWeight: 400
    lineHeight: 0.95
  page-title:
    fontFamily: "League Gothic, Arial Narrow, sans-serif"
    fontSize: "clamp(3rem, 6vw, 5.25rem)"
    fontWeight: 400
    lineHeight: 0.95
  ticket-title:
    fontFamily: "League Gothic, Arial Narrow, sans-serif"
    fontSize: "clamp(2.75rem, 5vw, 4rem)"
    fontWeight: 400
    lineHeight: 0.95
  subhead:
    fontFamily: "League Gothic, Arial Narrow, sans-serif"
    fontSize: "clamp(2rem, 3.4vw, 2.75rem)"
    fontWeight: 400
    lineHeight: 1
  figure:
    fontFamily: "League Gothic, Arial Narrow, sans-serif"
    fontSize: "2rem"
    fontWeight: 400
    lineHeight: 1
  lead:
    fontFamily: "Libre Franklin, Arial, sans-serif"
    fontSize: "clamp(1.125rem, 1.7vw, 1.375rem)"
    fontWeight: 400
    lineHeight: 1.45
  small:
    fontFamily: "Libre Franklin, Arial, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 400
    lineHeight: 1.45
  caption:
    fontFamily: "Libre Franklin, Arial, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.4
  micro:
    fontFamily: "Libre Franklin, Arial, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: 1.3
  title:
    fontFamily: "Libre Franklin, Arial, sans-serif"
    fontSize: "1.1875rem"
    fontWeight: 600
    lineHeight: 1.3
  body:
    fontFamily: "Libre Franklin, Arial, sans-serif"
    fontSize: "1.0625rem"
    fontWeight: 400
    lineHeight: 1.55
  typewriter:
    fontFamily: "Courier Prime, Courier New, monospace"
    fontSize: "1rem"
    lineHeight: 1.35
spacing:
  gutter: "clamp(1.125rem, 4vw, 3.5rem)"
  section: "clamp(4rem, 9vw, 8rem)"
rounded:
  card-corner: "1.75rem"
  hole: "50%"
  notch-small: "0.3rem"
  notch-tab: "0.31rem"
  notch-button: "0.4rem"
  notch-mark: "0.48rem"
  notch-hole: "0.5rem"
  notch-card: "0.55rem"
  notch-edge: "0.6rem"
  notch-large: "1.1rem"
  data-end: "4px"
components:
  button:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.card-green-pale}"
    padding: "0.6rem 1.5rem 0.6rem 1rem"
    height: "3.25rem"
  button-on-ink:
    backgroundColor: "{colors.card-canary}"
    textColor: "{colors.ink}"
  card-kept:
    backgroundColor: "{colors.card-green-pale}"
    textColor: "{colors.ink}"
  card-fallen:
    backgroundColor: "{colors.card-salmon}"
    textColor: "{colors.ink}"
---

# Design System: Aegis website

## Overview

**Creative North Star: "The needle-sorted card deck"**

Before computers, libraries sorted edge-notched cards: every card had holes along its edge, a property
was recorded by cutting a hole open to the edge, and a steel needle pushed through the deck lifted all
cards but the notched ones, which fell out. That is what Aegis does with the strings of a file, so the
site shows it: each string is a card, its properties are holes and notches, harmless ones hang on the
needle and credentials fall.

The page itself is such a deck. Every section is one sheet of coloured stock with a punched top edge, open
at the place the navigation names. Print is the reference, not a screen: flat stock, one ink, condensed
poster lettering and a typewriter face for what was typed on the cards.

**Key Characteristics:**

- one whole colour per section, dark green ink as the only other colour on it
- holes and notches carry meaning; nothing is punched as ornament
- depth comes from cut-outs that show the next sheet, never from shadows
- one moment of motion: the deck is punched and sorted once when it comes into view, then hangs swaying
  a little on its needle until a hand takes it
- the same deck by day and at night: light from 07:00 to 19:00 by the visitor's clock, or as they choose

## Colors

Card stock under one ink.

### Primary

- **Card Green** (#8fd6a8): the first sheet, the install sheet and the browser's theme colour.
- **Ink** (#0d3226): all text, buttons, code blocks and the sheet that holds the scanner.

### Secondary

- **Canary** (#f7d94f): the explaining sheet, the text field of the scanner, the Aegis card in comparisons.
- **Salmon** (#f7977d): a string that is a credential, and the privacy sheet.
- **Blue** (#9fc9ee): the results sheet.

### Neutral

- **Pale Green** (#d3f0dc): cards at rest, text on ink.
- **Steel** (#5d6f76, #c4d0d4): the needle, nothing else.

### At night

The same deck dyed dark and printed in pale ink. Every stock keeps its hue: Green #0f2b20, Pale Green
#22473a, Canary #3d3511, Salmon #6e2c1e, Blue #14304a, under Ink #dcefe3 (at least 8.5:1 on every one).
The ink sheet becomes the darkest stock, #08140f. Buttons on it stay light Canary with dark ink (`--lit`),
by day and at night.

### Data inks

Three inks for severity, only on the ink sheet, by day and at night: High #cc4d3a, Medium #bd9515,
Low #5a9be0. Checked with the palette validator against both ink sheets: lightness band, chroma,
colour-blind separation (worst pair 10.4) and 3:1 against the sheet all pass. A legend and the table
below the chart always say the same in words. A single series is drawn in Ink.

### Named Rules

**The One Stock Rule.** A sheet is one flat colour from edge to edge. No tints, gradients or panels of a
second colour, except cards lying on it.

## Typography

**Display Font:** League Gothic. **Body Font:** Libre Franklin. **Typewriter Font:** Courier Prime. All three
are served from the site itself.

### Hierarchy

- **Display** (400, up to 8.5rem, 0.92): the sorted result as a sentence, once per page.
- **Headline** (400, up to 5.25rem, 0.95): one per sheet, balanced.
- **Title** (600, 1.1875rem): parts of a sheet.
- **Body** (400, 1.0625rem, 1.55): at most 66 characters wide.
- **Typewriter** (1rem): only what came from a file or goes into a terminal.

## Layout

Sheets run over the full width, with a gutter that grows with the window. Grids fill themselves: cards are at
least 8.25rem wide, comparison cards 17rem. Two columns start at 52rem. On the start page the
navigation and the punched edge of every sheet share six columns, so a notch sits under its name.

## Elevation & Depth

No shadows. A hole shows the sheet behind it in that sheet's colour; a fallen card hangs lower and a little
askew.

## Shapes

Cards and buttons have one cut corner, top right, like a punched card. Holes are circles; a notch is the same
hole opened to the edge with rounded inner corners, whose radius is always half the height of its hole (the
`notch-*` steps). The data end of a bar is rounded 4px; its foot sits square on the axis.

## Components

### Buttons

A cut card with one punched hole on the left. On hover and press the hole opens into a notch. Focus is a 3px ring
inside the shape, because the cut would clip one outside.

### Cards on the needle

What a string looks like, its line, six holes along the left edge and the verdict. The verdict is always written out, so
colour and position are never the only signal.

### Coding cards

Two large cards side by side: the same six properties punched for a hash and for a key.

### A thousand files

One hole per clean file, filled with ink where a scanner raised a false alarm. Both figures stand next to it as text.

### Navigation

A hole above each name, at the place where the sheet it leads to is notched.

### Masthead

The name in poster type, the pages, the account link and the colour switch: three tabs (Auto, Light, Dark)
edged in ink, the chosen one filled, its hole opened into a notch. Signed in, the account link reads
"Sam's dashboard", taken from this browser without a request.

### The deck in three dimensions

The cards of the start page on a steel needle: Found, Punched, Sorted, Offline. three.js draws them in a
worker on an offscreen canvas, so the page itself never waits for the graphics card; the worker also prints
the card paper with the site's own fonts. Every surface is flat stock without light or shade, the needle two
tones of steel, and each card's verdict stands along its punched edge like the spine of a book, so it can
be read when the cards are close. The visitor can drag to turn the deck and pick a step. The flat cards stay
in the page for screen readers: a script in the head marks a browser that can draw (`gl`), which reserves the
deck's room before the first paint and hides the flat cards from the eye only. A browser without the means to
draw keeps the flat cards. Where drawing fails after the page is up (WebGL refused, a lost graphics context),
pictures of the same scene take the same room, one per step and colour mode (`scripts/deck-stills.mjs`
renders them), so nothing on the page moves; that browser is shown the pictures directly for a week.
Reduced motion shows the sorted deck and nothing moves.

A card can be picked up: a click or a tap on it, or the arrow keys on the focused stage, swings it out on
the needle and opens its ticket over the stage, on the side away from the card (along the foot of a narrow
screen). The ticket is the card's own stock with the cut corner: the verdict in words on an ink chip, what
the string is, why it fell or stayed, what to do, and the six punched properties as open or closed holes
(`scripts/explain.ts` holds the words for every kind of key the rules name). Touched, a card rings like a
struck steel bar, made in the browser from four partials, lower for a credential; only a hand on a card
plays it, and the Sound switch by the deck turns it off for good. The flat cards open the same ticket.

The deck also takes the visitor's own cards: after the demo has sorted a text, "Put them on the 3D deck"
threads them on from the tip of the needle (18 at most, credentials first) and the steps speak of "your
text"; "Back to the example" deals the example again. The dashboard has the same deck for one saved scan
(Found, Named, Sorted, Kept): cards without punched properties, since a report keeps none, titled by what
the scanner took each finding for. A clean scan says so instead; flat cards stand in where it cannot draw.

### Tickets

Every account task is one pale card with the cut corner, hung on the needle through a hole at the top
centre. Fields are Canary slips with a 2px ink rule; a wrong field turns Salmon and its message is written
in a Salmon slip above the button. A form says one thing at a time.

### Dashboard

A greeting by the clock, one sentence on the latest scan and how it compares with the one before, the
slot to add a report (dashed until a file is near), project tabs, the chart on the ink sheet with
stacked columns per scan, two ink bar lists, and the ledger: a table with an ink rule under every line.
A scan without findings is a closed hole on the baseline, never a sliver; each column carries its total,
and a second scan on the same day is labelled with its time. On a phone each ledger row folds into two
lines: when, project and Delete, then every number with its name. Deleting asks once more in place, with
the safe answer focused. A saved report drops onto the chart.

### Results

Tables with ink bars in their cells; a value beyond the scale ends in a jagged cut. On a phone each row
becomes a block, every number with its name before it, so nothing hides behind a sideways scroll. Each
target is a card with a closed hole when met and an open notch when missed. Per family, three marks on one
rail, told apart by shape: filled dot, ring, square. Numbers are shortened against Aegis: shares found are
rounded down, false alarms up, and 100% is shown only when nothing was missed.

### Changes

One pale ticket per release, newest first: the version alone in League Gothic, the date on a small line
beneath, the kinds of change as plain titles, each change marked with a closed hole. On a wide screen the
version stands beside its changes.

## Do's and Don'ts

### Do:

- **Do** write the verdict next to every colour.
- **Do** read every number from a committed results file when the site is built.
- **Do** keep text on stock in Ink (#0d3226); it has at least 6.4:1 on every one. At night, #dcefe3 has 8.5:1.
- **Do** show the weak results next to the strong ones.
- **Do** round a number against Aegis, never in its favour.

### Don't:

- **Don't** add shadows, gradients, blur or rounded panels.
- **Don't** punch holes that mean nothing.
- **Don't** use the typewriter face for prose.
- **Don't** load anything from another address; the policy of the site refuses it. Only the six account
  pages may reach the account service, and nothing else.
