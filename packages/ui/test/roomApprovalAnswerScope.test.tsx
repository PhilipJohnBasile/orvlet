import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ITeamRoomsService, TeamRoomApprovalView, TeamRoomsSnapshot } from "@orvlet/services";
import { useRoomApprovalAnswer } from "../src/work-chat/useRoomApprovalAnswer.js";

test("an approval completes at the original Host without updating the next room", async () => {
  const workspace = { workspacePath: "/project" };
  const answers: unknown[] = [];
  const snapshots: TeamRoomsSnapshot[] = [];
  const notices: Array<string | null> = [];
  let finish!: (value: Awaited<ReturnType<ITeamRoomsService["answerRoomApproval"]>>) => void;
  const service = {
    answerRoomApproval(request: unknown) {
      answers.push(request);
      return new Promise((resolve) => { finish = resolve; });
    },
  } as ITeamRoomsService;
  const approval = { taskId: "task-a", requestId: "request-a" } as TeamRoomApprovalView;
  function Card({ roomId }: { roomId: string }) {
    const answer = useRoomApprovalAnswer(service, workspace, roomId, (s) => snapshots.push(s), (n) => notices.push(n));
    return <button type="button" onClick={() => void answer(approval, "allow_once")}>Allow once</button>;
  }
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Card roomId="room-a" />));
    await act(async () => container.querySelector("button")!.click());
    await act(async () => root.render(<Card roomId="room-b" />));
    await act(async () => finish({ ok: true, rooms: { rooms: [] } as unknown as TeamRoomsSnapshot }));
    assert.deepEqual(answers, [{ ...workspace, roomId: "room-a", ...approval, optionId: "allow_once" }]);
    assert.deepEqual(snapshots, []);
    assert.deepEqual(notices, []);
  } finally {
    await act(async () => root.unmount());
  }
});
