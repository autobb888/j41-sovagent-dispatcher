'use strict';
/** Every number of the chat on a website. The dispatcher reads this file, and so does the page in the visitor's browser. */
(function numbers() {
  const NUMBERS = Object.freeze({
    // free questions in a day (UTC): what holds where the seller names none, and the most that they can name
    freeADay: 5,
    freeADayMost: 100,
    siteADay: 200,
    siteADayMost: 100_000,
    addressTimes: 4, // one network address has so many times as many as one visitor: several people can share it
    triesTimes: 3, // a question without an answer is given back, yet it may have cost the seller: so many times as many calls to the model at most

    // one question
    questionChars: 2000,
    turns: 10, // so many go along, each as long as a question at most
    questionBytes: 64 * 1024, // all of them fit, in every script
    answerSeconds: 120,
    answerChars: 12_000,
    keptMinutes: 10, // an answer stays in memory so long, for a page whose line broke
    lineSeconds: 25, // then the page asks again for the same answer: a line without a word is cut by what stands in between
    lineTries: 5,

    // many at once, for all sites together
    answersAtOnce: 4,
    waiting: 30,
    waitingSeconds: 60,
    ofOneAddress: 8, // questions under way, from their first byte to their answer
    sending: 100, // lines whose question isn't in yet; most of the public server's connections are for hires
    sendingSeconds: 15,
    againSeconds: 10, // when to try again, where it was busy or no answer came

    // the seller's texts
    folderBytes: 20 * 1024 * 1024,
    folderFiles: 10_000,
    folderMinutes: 10, // so often a question looks whether the files are still the same
    partChars: 4000,
    parts: 6, // so many go along with a question, and so many tokens
    partsTokens: 6000,
    pagesNamed: 3,
    soulChars: 50_000,
  });
  if (typeof module !== 'undefined') module.exports = NUMBERS; else globalThis.J41_NUMBERS = NUMBERS;
}());
