// Acceptance can run against older packaged apps. Keep both warnings visible to negative checks.
export const sendFailureBanner =
  /Failed to send(?:\. Try again later\.)?|Orvlet couldn't confirm delivery\. Check the task before sending again\./u;
export const exactSendFailureBanner = new RegExp(`^(?:${sendFailureBanner.source})$`, "u");
