'use strict';
/** What can be typed after `j41-dispatcher account`, and whether it changes something. */
const USAGE = 'account show <sovagent or VerusID> | account page <sovagent> [--tagline …] | account sovguard <sovagent> [none|junction41]';

/** The options that say something of a page. */
const FIELDS = ['name', 'tagline', 'about', 'aboutFile', 'picture', 'website', 'contact', 'link', 'languages', 'featured'];
const isTyped = (value) => value !== undefined && !(Array.isArray(value) && !value.length);
/** Those of them that were typed. */
const typedFields = (options) => FIELDS.filter((name) => isTyped(options[name]));
const isPageChange = (options) => Boolean(options.empty || options.file !== undefined || typedFields(options).length);
/** Does this write something on the VerusID? */
const writesAccount = ({ action, word, options }) => (action === 'page' ? isPageChange(options) : action === 'sovguard' && word !== undefined);

module.exports = { USAGE, isPageChange, typedFields, writesAccount };
