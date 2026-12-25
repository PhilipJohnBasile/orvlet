#!/usr/bin/env node
// Scripted motion runtime double for row 1454 tests (specs/motion-generation-row1454.md): speaks
// the orvlet-motion-runtime-v1 stdin/stdout protocol with a prompt-dependent walk cycle. It is
// not a learned model. --mode selects a failure for refusal tests.
const mode = process.argv[process.argv.indexOf("--mode") + 1] ?? "ok";
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  const request = JSON.parse(input);
  if (request.protocol !== "orvlet-motion-runtime-v1") {
    process.stderr.write("unknown protocol\n");
    process.exit(2);
  }
  if (mode === "exit") {
    process.stderr.write("fixture runtime: weights file is damaged\n");
    process.exit(3);
  }
  if (mode === "hang") {
    setInterval(() => {}, 1000);
    return;
  }
  const speed = /run/iu.test(request.prompt) ? 2 : 1;
  const frames = [];
  const count = mode === "short" ? request.frameCount - 1 : request.frameCount;
  for (let frame = 0; frame < count; frame += 1) {
    const t = frame / request.fps;
    const swing = Math.sin(t * Math.PI * 2 * speed) * 30;
    const row = [0, 96 + Math.abs(Math.sin(t * Math.PI * 2 * speed)) * 2, t * 100 * speed];
    for (const name of request.joints) {
      if (name === "LeftLeg") row.push(0, swing, 0);
      else if (name === "RightLeg") row.push(0, -swing, 0);
      else if (name === "Spine") row.push(swing / 10, 0, 0);
      else row.push(0, 0, 0);
    }
    frames.push(row);
  }
  if (mode === "nan") frames[0][3] = null;
  process.stdout.write(JSON.stringify({ frames }));
});
