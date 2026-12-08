import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AudioCapture } from './audioCapture.ts';
import { beginRecording, finishRecording, newRecording, releaseRecording } from './recording.ts';

test('cancelling or stopping while capture opens stops the capture without starting recognition', async () => {
  let stopped = 0;
  let opened = 0;
  let resolveCapture!: (capture: AudioCapture) => void;
  const openCapture = () => new Promise<AudioCapture>((resolve) => {
    resolveCapture = resolve;
  });

  const cancelled = newRecording();
  const startingCancelled = beginRecording(cancelled, openCapture, () => {
    opened += 1;
  });
  releaseRecording(cancelled);
  resolveCapture({ stop: () => { stopped += 1; } });
  assert.equal(await startingCancelled, false);
  assert.equal(stopped, 1);
  assert.equal(opened, 0);
  assert.equal(cancelled.capture, null);

  const stopping = newRecording();
  const startingStopped = beginRecording(stopping, openCapture, () => {
    opened += 1;
  });
  stopping.stopping = true;
  assert.equal(await finishRecording(stopping, () => 'ignored'), '');
  resolveCapture({ stop: () => { stopped += 1; } });
  assert.equal(await startingStopped, false);
  assert.equal(stopped, 2);
  assert.equal(opened, 0);
});

test('finishRecording waits for browser speech when active and returns written text', async () => {
  const recording = newRecording();
  let stoppedSpeech = false;
  recording.speech = {
    stop: () => {
      stoppedSpeech = true;
      recording.markEnded();
    },
    cancel: () => undefined,
  };
  const text = await finishRecording(recording, () => 'hello world');
  assert.equal(stoppedSpeech, true);
  assert.equal(text, 'hello world');
});
