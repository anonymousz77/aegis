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
typography:
  display:
    fontFamily: "League Gothic, Arial Narrow, sans-serif"
    fontSize: "clamp(3.5rem, 9.1vw, 8.5rem)"
    fontWeight: 400
    lineHeight: 0.92
    letterSpacing: "-0.005em"
  headline:
    fontFamily: "League Gothic, Arial Narrow, sans-serif"
    fontSize: "clamp(2.75rem, 6vw, 5.25rem)"
    fontWeight: 400
    lineHeight: 0.95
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
- one moment of motion: the deck is sorted once when the page opens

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
hole opened to the edge with rounded inner corners.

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

## Do's and Don'ts

### Do:

- **Do** write the verdict next to every colour.
- **Do** read every number from a committed results file when the site is built.
- **Do** keep text on stock in Ink (#0d3226); it has at least 6.4:1 on every one.

### Don't:

- **Don't** add shadows, gradients, blur or rounded panels.
- **Don't** punch holes that mean nothing.
- **Don't** use the typewriter face for prose.
- **Don't** load anything from another address; the policy of the site refuses it.
