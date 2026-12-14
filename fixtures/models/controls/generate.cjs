'use strict';

const { tool } = require('../cases.cjs');
const { main } = require('../generate.cjs');
const { controlCases } = require('./cases.cjs');

main(controlCases(tool));
