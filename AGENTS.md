# Talaris

[DESIGN.md](DESIGN.md) is the only source of design truth. Every interface change follows it.

- Change the design in DESIGN.md first, then `apps/desktop/src/tokens.css`, which carries its values.
- Components live in `apps/desktop/src/components.css` and take colour, type, shadow and blur from the tokens. Add each new component and its states to the component page.
- The website's components live in `apps/site` and show themselves there. Its stylesheet, `apps/site/src/styles/site.css`, takes the same tokens and is held to DESIGN.md by the same check.
- `npm test` in `apps/desktop` checks the stylesheets and text contrast against DESIGN.md.
