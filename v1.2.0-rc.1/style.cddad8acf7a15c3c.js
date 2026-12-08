export const styles = `
:host { all:initial; display:block; min-width:0; color-scheme:light; }
.widget {
  --ink:#162a3b; --muted:#526577; --blue:#1868a8; --deep:#115488; --line:#cbd7e1;
  --good:#206a3c; --bad:#a63135; --focus:#287fb8;
  width:100%; min-width:0; overflow-wrap:break-word; word-wrap:break-word;
  color:var(--ink); font:400 16px/1.5 "Segoe UI",Roboto,Arial,sans-serif;
  text-align:left; letter-spacing:normal; direction:ltr;
}
*,*::before,*::after { box-sizing:border-box; }
h1,h2,p,fieldset,figure { margin:0; }
h1 { font-size:22px; line-height:1.44; font-weight:600; }
h2 { font-size:19px; line-height:1.4; }
.card { background:white; border:1px solid #d5dfe8; border-radius:15px; box-shadow:0 2px 5px rgba(21,45,66,.055); }
.state,.question { padding:18px; padding:clamp(16px,3.25%,30px); }
.state > p,.state > button,.state > .clock { margin-top:16px; }
.state h1 { font-size:26px; line-height:1.25; }
.summary { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; }
.summary.timed { padding:16px 20px; padding:clamp(16px,2.8%,26px); margin-bottom:16px; }
.summary:not(.timed) { padding:4px 0; }
.progress-info { min-width:0; }
.progress-info > *,.clock > * { display:block; }
.position { font-size:18px; font-weight:600; }
.count,.mode-label,.eyebrow,.saved { color:var(--muted); }
.timed .progress-info { margin-left:auto; padding-left:12px; text-align:right; }
.count,.mode-label { font-size:14px; }
.mode-label { margin-bottom:2px; }
.eyebrow,.kicker { font-size:13px; line-height:1.45; font-weight:700; letter-spacing:.065em; text-transform:uppercase; }
.time { font-weight:700; font-variant-numeric:tabular-nums; line-height:1.18; font-size:34px; }
.time.urgent,.negative { color:var(--bad); }
.positive { color:var(--good); }
.tallies { display:flex; flex-wrap:wrap; align-items:center; font-size:16px; font-weight:600; }
.tallies > span { margin:3px 12px 3px 0; }
.timed .tallies { flex-basis:100%; }
progress { display:block; width:100%; height:8px; margin:8px 0 16px; overflow:hidden; border:0; border-radius:10px; background:#dbe4eb; color:var(--blue); }
progress::-moz-progress-bar { background:var(--blue); border-radius:10px; }
progress::-webkit-progress-bar { background:#dbe4eb; border-radius:10px; }
progress::-webkit-progress-value { background:var(--blue); border-radius:10px; }
button,select,input { font:inherit; }
button,select { color:var(--ink); border:1px solid var(--line); border-radius:9px; background:white; min-height:44px; padding:8px 16px; max-width:100%; }
button { font-weight:600; cursor:pointer; line-height:1.3; }
button:hover:not(:disabled),select:hover:not(:disabled) { border-color:#7997af; background:#f1f6fa; }
button.primary { background:var(--blue); border-color:var(--blue); color:white; }
button.primary:hover:not(:disabled) { background:var(--deep); border-color:var(--deep); }
button.quiet { background:transparent; border-color:transparent; font-size:14px; color:var(--muted); }
button:disabled { cursor:default; background:#f5f7f9; border-color:#d7dfe6; color:#657788; }
button.primary:disabled { background:#e8f0f6; border-color:#dae5ed; color:#526c82; }
button:focus,select:focus { outline:3px solid var(--focus); outline-offset:2px; }
h1:focus { outline:none; }
.nav { display:flex; flex-wrap:wrap; max-height:204px; overflow:auto; padding:4px 0; margin:8px 0 14px; }
.nav button { min-width:44px; padding:7px; margin:3px; font-weight:500; font-variant-numeric:tabular-nums; }
.nav [aria-current] { box-shadow:0 0 0 3px var(--focus); }
.jump { display:flex; flex-wrap:wrap; align-items:center; margin:12px 0 0; }
.jump strong { margin-right:auto; padding:4px 10px 4px 0; }
.jump label { font-size:14px; margin:2px 6px 2px 0; }
.jump input { width:5.5em; max-width:100%; min-height:44px; border:1px solid var(--line); border-radius:8px; padding:6px; }
.selected,.nav .selected { background:#eaf2f9; border-color:#8bafc9; }
.right,.nav .right { background:#e9f5ec; border-color:#a3d1ad; color:var(--good); }
.wrong,.nav .wrong { background:#fbebeb; border-color:#e8b2b4; color:var(--bad); }
.question { min-width:0; }
.kicker { margin:0 0 12px; color:var(--blue); }
fieldset { min-width:0; padding:0; border:0; margin-top:16px; }
legend { max-width:100%; padding:0; margin-bottom:8px; color:var(--muted); font-size:15px; }
.choice,.item { display:flex; align-items:center; position:relative; min-height:50px; min-width:0; padding:10px 14px; border:1.5px solid var(--line); border-radius:10px; }
.choice + .choice,.item + .item,.item + button { margin-top:8px; }
.choice { cursor:pointer; }
.choice:not(.right):not(.wrong):not(.selected):hover { border-color:#88a2b7; }
fieldset:disabled .choice { cursor:default; }
.choice input { position:absolute; margin:0; width:25px; height:25px; opacity:0; }
.marker { display:flex; align-items:center; justify-content:center; flex:0 0 25px; width:25px; height:25px; margin-right:13px;
  border:2px solid #bdccd9; border-radius:50%; background:white; font:700 19px/1 Arial,sans-serif; }
input[type=checkbox] + .marker { border-radius:6px; }
.choice input:focus + .marker { outline:3px solid var(--focus); outline-offset:3px; }
.choice.selected { background:#eaf2f9; border-color:#8bafc9; }
.choice.selected .marker { border-color:var(--blue); color:white; background:var(--blue); }
.choice.selected input[type=radio] + .marker { box-shadow:inset 0 0 0 4px white; }
.choice.right { background:#e9f5ec; border-color:#a3d1ad; }
.choice.wrong { background:#fbebeb; border-color:#e8b2b4; }
.choice.right .marker { background:var(--good); border-color:var(--good); color:white; }
.choice.wrong .marker { background:var(--bad); border-color:var(--bad); color:white; }
.option-content { min-width:0; color:var(--ink); font-size:18px; }
.item { flex-wrap:wrap; }
.item > span:first-child { min-width:0; margin:4px 8px 4px 0; }
.arrows,.dialog-actions,.controls,.action-group { display:flex; align-items:center; flex-wrap:wrap; }
.arrows,.item select { margin-left:auto; }
.arrows button { min-width:44px; padding:4px; margin:2px; }
.gallery { display:flex; flex-wrap:wrap; margin:4px -4px 12px; }
.gallery figure { flex:1 1 120px; padding:8px; margin:4px; border:1px solid var(--line); border-radius:8px; min-width:0; }
figcaption,.saved { font-size:14px; }
.picture { display:block; min-width:0; max-width:100%; }
.picture img { display:block; max-width:100%; max-height:240px; object-fit:contain; margin:6px 0; }
.saved,.feedback { margin-top:14px; }
.feedback,.notice { border-width:1px; border-style:solid; border-radius:9px; padding:12px 14px; }
.feedback strong { display:block; font-weight:700; }
.feedback p { margin-top:2px; }
.notice { background:#fff5de; border-color:#ddc995; color:#644a12; margin:14px 0; }
.controls { justify-content:space-between; margin-top:6px; }
.action-group { max-width:100%; }
.action-group:last-child { margin-left:auto; justify-content:flex-end; }
.action-group button,.dialog-actions button { margin:4px 3px; }
.overlay { position:fixed; z-index:2147483647; top:0; right:0; bottom:0; left:0; display:flex; align-items:center; justify-content:center; padding:12px; background:rgba(23,38,51,.52); }
.dialog { width:100%; max-width:500px; max-height:100%; overflow:auto; padding:22px; box-shadow:0 12px 48px rgba(18,33,49,.22); }
.dialog h2 { font-size:22px; }
.dialog p { margin-top:14px; }
.dialog-actions { justify-content:flex-end; margin:18px -3px -4px; }
.review { border-top:1px solid var(--line); padding:16px 0; margin-top:14px; }
.review p { margin-top:6px; }
.score { color:var(--blue); font-size:30px; font-weight:700; }
.sr { position:absolute; width:1px; height:1px; margin:-1px; padding:0; border:0; overflow:hidden; clip:rect(0,0,0,0); clip-path:inset(50%); white-space:nowrap; }
@media (forced-colors:active) {
  .marker,.nav [aria-current] { border:2px solid ButtonText; }
  .choice.selected input[type=radio] + .marker::after { content:'●'; color:ButtonText; }
  .choice.selected input[type=checkbox] + .marker { color:ButtonText; }
}
`;
