const assert = require('assert');
const {
  formatTranscriptFromMapping,
  parseDiarizedTranscript,
  repairSpeakerMapping
} = require('./services/openaiService');

function mapWithBadModelGuess(rawTranscript, modelMapping) {
  const turns = parseDiarizedTranscript(rawTranscript);
  const repairedMapping = repairSpeakerMapping(modelMapping, turns);
  return {
    repairedMapping,
    formattedTranscript: formatTranscriptFromMapping(rawTranscript, repairedMapping)
  };
}

function testReceptionistSdrCustomerCorrection() {
  const rawTranscript = [
    'Speaker 0: Hello, thanks for calling Toyota of Seattle. How can I help you?',
    'Speaker 1: Hi there, I was looking to speak with the General Manager. My name is Kaustubh and I am calling from Spyne.',
    'Speaker 0: Who can I say is calling? One moment.',
    'Speaker 2: This is Bob, what is this regarding?',
    'Speaker 1: We help dealerships automate after-hours website leads with voice AI. Would you like a demo?',
    'Speaker 2: We already have a BDC team and I am not interested.'
  ].join('\n');

  const { repairedMapping, formattedTranscript } = mapWithBadModelGuess(rawTranscript, {
    'Speaker 0': 'SDR',
    'Speaker 1': 'Customer',
    'Speaker 2': 'SDR'
  });

  assert.deepStrictEqual(repairedMapping, {
    'Speaker 0': 'Receptionist',
    'Speaker 1': 'SDR',
    'Speaker 2': 'Customer'
  });

  assert.match(formattedTranscript, /^Receptionist: Hello, thanks for calling/m);
  assert.match(formattedTranscript, /^SDR: Hi there, I was looking to speak/m);
  assert.match(formattedTranscript, /^Customer: We already have a BDC team/m);
}

function testTwoSpeakerDirectCallCorrection() {
  const rawTranscript = [
    'Speaker 0: Hello?',
    'Speaker 1: Hi, am I speaking with Patrick?',
    'Speaker 0: Yes. What is this regarding?',
    'Speaker 1: My name is Drishti and I am calling from Spyne about your website leads after hours.',
    'Speaker 0: No, I am not interested.'
  ].join('\n');

  const { repairedMapping, formattedTranscript } = mapWithBadModelGuess(rawTranscript, {
    'Speaker 0': 'SDR',
    'Speaker 1': 'Customer'
  });

  assert.deepStrictEqual(repairedMapping, {
    'Speaker 0': 'Customer',
    'Speaker 1': 'SDR'
  });

  assert.match(formattedTranscript, /^Customer: Hello\?/m);
  assert.match(formattedTranscript, /^SDR: My name is Drishti/m);
  assert.match(formattedTranscript, /^Customer: No, I am not interested/m);
}

function testPlainTextFormattingKeepsHtmlOut() {
  const rawTranscript = [
    'Speaker 0: Thanks for calling Honda. How may I direct your call?',
    'Speaker 1: I am calling from Spyne about voice AI.',
    'Speaker 0: <p>One moment.</p>'
  ].join('\n');

  const { formattedTranscript } = mapWithBadModelGuess(rawTranscript, {
    'Speaker 0': 'Receptionist',
    'Speaker 1': 'SDR'
  });

  assert.doesNotMatch(formattedTranscript, /<[^>]+>/);
  assert.match(formattedTranscript, /^Receptionist: One moment\.$/m);
}

testReceptionistSdrCustomerCorrection();
testTwoSpeakerDirectCallCorrection();
testPlainTextFormattingKeepsHtmlOut();

console.log('Speaker mapping tests passed.');
