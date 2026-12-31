import { type ReviewState } from "./review-state";
import { runStudyAction } from "./review-study";

export async function onStudy(_state: ReviewState, el: HTMLElement, action: string): Promise<void> {
  await runStudyAction(action, el);
  return;
}
