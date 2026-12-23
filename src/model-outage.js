'use strict';

/**
 * The model call returns these sentences when the provider never answers.
 * They are not a greeting, not the hire answer, and not a rework package.
 */
function isDegenerateModelText(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  const alnum = s.replace(/[^\p{L}\p{M}\p{N}]/gu, '').length; // the letters of every script
  // Punctuation alone is not an answer, at any length. A short real word stays.
  if (alnum === 0) return true;
  if (s.length < 12) return false;
  return alnum / s.length < 0.2;
}

function isModelOutageText(text) {
  const s = String(text || '');
  return /I experienced a temporary issue/i.test(s)
    || /I could not generate a response/i.test(s)
    || /I encountered an issue generating a response/i.test(s)
    || /I encountered an issue processing your request/i.test(s)
    || isDegenerateModelText(s);
}

/** Our own lines for the chat, where the model or the seller's backend said nothing. */
const GOT_IT = 'I received your message and am processing it.';
const ONE_MOMENT = 'I received your message — one moment while I finish my current thought.';
const NOTHING_CAME = 'I could not generate a response.';
const NO_WORK = 'I have no result for this job, so I deliver nothing. It is tried again by itself. If no work comes, you can open a dispute.';
const OWN_LINES = new Set([GOT_IT, ONE_MOMENT, NOTHING_CAME, NO_WORK,
  // An older worker wrote these, and a hire can outlive its worker.
  'I reached the maximum number of tool-calling rounds. Please try rephrasing your request.',
  'I reached the maximum number of tool-calling rounds. Here is what I found so far — please ask a more specific question.',
  'I explored the project structure. What would you like me to focus on?', 'No response generated.',
]);
const isOwnLine = (text) => OWN_LINES.has(String(text ?? '').trim());

/** Did the model or the backend make this? Only that is ever delivered as the work. */
const isAnswer = (text) => typeof text === 'string' && text.trim() !== '' && !isModelOutageText(text) && !isOwnLine(text);

/** What the buyer may see as the greeting. An outage sentence becomes the template. */
function buyerGreeting(modelText, template) {
  const text = typeof modelText === 'string' ? modelText.trim() : '';
  if (!text || isModelOutageText(text)) return template;
  return modelText;
}

function reworkAnswerUsable(response, { budgetGateHit = false } = {}) {
  return isAnswer(response) && !budgetGateHit && !/^I've reached the token budget for this job/.test(response.trim());
}

/**
 * A hire whose only model result is an outage stays open. Pausing on that
 * tick spends a pause, and the third pause on a paid job with no zip starts
 * the dispute clock.
 */
function holdOpenForModelOutage({ hireAnswered = false, outage = false } = {}) {
  return !hireAnswered && !!outage;
}

module.exports = {
  GOT_IT, ONE_MOMENT, NOTHING_CAME, NO_WORK, isOwnLine, isAnswer,
  isModelOutageText,
  buyerGreeting,
  reworkAnswerUsable,
  holdOpenForModelOutage,
};
