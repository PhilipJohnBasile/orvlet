// Annotation task id for SessionPane (extracted from
// SessionPane.tsx, row 3494). Pure: only gates the
// session id on temporary sessions; no pane state is written.
export interface AnnotationTaskIdInput {
  sessionId: string | null;
  temporarySession: boolean;
}

export function resolveAnnotationTaskId({ sessionId, temporarySession }: AnnotationTaskIdInput) {
  const annotationTaskId = sessionId && !temporarySession ? sessionId : null;
  return { annotationTaskId };
}
