import catalog from './tutorials.json';
import type { DemoVertical } from './public-demos';

type TutorialStep = {
  heading: string;
  instruction: string;
  prompt?: string;
  box: number[] | null;
  start: number;
};

export type Tutorial = {
  vertical: DemoVertical;
  id: string;
  title: string;
  description: string;
  duration: number;
  resultFocus: number[];
  assistant?: boolean;
  report?: boolean;
  steps: TutorialStep[];
};

export const tutorials = catalog as Tutorial[];

export function workspaceTutorials(vertical: DemoVertical) {
  return tutorials.filter((tour) => tour.vertical === vertical);
}

export function mediaPath(tour: Tutorial) {
  return `/demo/tours/${tour.vertical}/${tour.id}`;
}

export function tutorialPath(tour: Tutorial, video = false) {
  return `/demo/${tour.vertical}?tour=${tour.id}${video ? '&mode=video' : ''}`;
}

export function timestamp(seconds: number) {
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}
