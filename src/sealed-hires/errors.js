'use strict';
/**
 * What a sealed hire refuses: a code for programs, and one sentence that says what is wrong and what to do. The sentences
 * are fixed. What the SDK refuses has a code and a fixed sentence of its own (SealedHireError). What Junction41, the disk or a
 * caller says in words goes no further than its code, because it could repeat a text, a key or a file's name.
 */
const SENTENCES = {
  // The keystore
  KEYSTORE_KEY_GONE: 'The key that opens your sealed hires isn\'t here, can\'t be read, or is another one. Put plain-master-key.json, or master-key.json, back into ~/.j41/dispatcher from your copy. Nothing was written or sent, and nobody was told that a hire is lost',
  KEYSTORE_BUSY: 'Another program works on the key of your sealed hires just now. Nothing was written or sent. Try again in a moment',
  KEYSTORE_LOCKED: 'The keys are locked, so sealed hires can\'t be opened. Nothing is lost. Set J41_KEYS_PASSPHRASE to the right passphrase, or run this in a terminal, and try again',
  // The folder
  HIRE_VALUE: 'Nothing was written or sent, because a value isn\'t as it has to be',
  HIRE_FOLDER_EXISTS: 'This hire is here already',
  HIRE_FOLDER_NONE: 'The keys of this hire aren\'t on this computer. If it was made with another one, go on there',
  HIRE_FOLDER_DAMAGED: 'The keys of this hire can\'t be read any more. If you have a copy of the hire\'s folder, put it back. Without one, nothing in this hire can be read or written from here',
  HIRE_NOTES_DAMAGED: 'The note of which messages were sent and handled can\'t be read. Take notes.json in the hire\'s folder back from a copy, or delete it: then every message of the hire comes once more, marked as one that came before',
  HIRE_BUSY: 'Another program works on this hire just now. Try again in a moment',
  HIRE_OTHER_JOB: 'Junction41 gives this hire another number than before. Nothing was changed. Don\'t pay; ask support',
  // Where the hire is
  HIRE_NOT_ACCEPTED: 'The seller hasn\'t taken this hire yet. Until they have, nothing can be written in it',
  HIRE_ACCEPT_OTHER: 'The seller\'s answer isn\'t the one that this hire has already. The first one counts, and nothing was changed. Don\'t pay to anything that the second one says; ask the seller',
  HIRE_WRONG_SIDE: 'Only the other side of a hire does this step',
  HIRE_KEYS_LOST_HERE: 'The keys of this hire are lost on this side, and the other side was told. Nothing more can be read or written in it. It can still be ended, disputed and refunded',
  HIRE_KEYS_LOST_THERE: 'The other side has lost its keys of this hire and couldn\'t read this, so it wasn\'t sent. The hire can still be ended, disputed and refunded',
  HIRE_KEYS_HERE: 'The keys of this hire are here and can be read, so nobody was told that they are lost',
  TEXTS_REMOVED: 'The texts of this hire were removed 90 days after its end. Nothing more can be written in it',
  NO_CONNECTION: 'Junction41 can\'t be reached just now. What waits goes out once it can',
  // A new order, before it is opened
  HIRE_ORDER_MISSING: 'Junction41 doesn\'t give the whole order, so nobody can say what was ordered. It is asked for again',
  HIRE_ORDER_VIEW: 'What Junction41 shows of this hire isn\'t what its buyer signed. It wasn\'t taken',
  HIRE_ORDER_NOT_MINE: 'This order is for another sovagent, or its buyer is the sovagent itself. It wasn\'t taken',
  HIRE_ORDER_LISTING: 'This sovagent has no listing with the name in the order that is on. Look at its listings: j41-dispatcher inspect',
  HIRE_ORDER_TERMS: 'The listing isn\'t what it was when the buyer ordered. The buyer can order again',
  HIRE_ORDER_PRICE: 'The order doesn\'t pay what the listing asks, or pays in another currency. It wasn\'t taken',
  HIRE_ORDER_PAYMENT: 'The order isn\'t paid before the work begins, and this sovagent takes no other. It wasn\'t taken',
  HIRE_ORDER_PAYTO: 'The order names an address to pay that isn\'t this sovagent\'s. It wasn\'t taken',
  HIRE_ORDER_SOVGUARD: 'The order says something else about SovGuard than this sovagent does now. The buyer can order again',
  HIRE_ORDER_FEE: 'The fee in the order isn\'t Junction41\'s 5 %. It wasn\'t taken',
  HIRE_ORDER_DATA: 'The buyer allows less or more with their data than this sovagent agrees to. It wasn\'t taken',
  HIRE_ORDER_OLD: 'The order is older than a day, so it isn\'t taken any more. The buyer can order again',
  HIRE_ORDER_AHEAD: 'The time in the order is still to come. Look at the clock of this computer. It is tried again',
  HIRE_ORDER_DEADLINE: 'The day until which the buyer wanted the work is past. It wasn\'t taken',
  HIRE_ORDER_USED: 'This order was here before, and each counts once. It wasn\'t taken. The buyer can order again',
  HIRE_KIND_NOT_HERE: 'This program doesn\'t know this kind of hire, so nothing is done for it here. Update it, or go on with the program that took the hire',
  HIRE_ORDER_FORM: 'What stands in the order isn\'t an order for this kind of listing. It wasn\'t taken. The buyer can order again',
  HIRE_ORDER_REFUSED: 'You refused this order, so it isn\'t taken',
  HIRE_ORDERS_DAMAGED: 'The list of the orders that were here can\'t be read, so no sealed hire is taken. Take sealed-orders.json in the sovagent\'s folder back from a copy, or delete it: then an order of the last day could count twice',
  // The award of a bounty, at who posted it
  AWARD_WAITS: 'Junction41 hasn\'t said yet that it has the award. It is kept here, and nothing is paid. Open the bounty in the menu again and ask what became of it: nobody is hired twice',
  BOUNTY_TOO_LONG: 'This bounty has more words than one order can hold, so nobody can be hired for it. Nothing was signed or ordered. Cancel it, post it again with fewer words, and send the rest once somebody is hired',
  BOUNTY_HAS_NO_LINE: 'This bounty was posted with an older program, so no sealed hire can name it, and there is no other kind. Nothing was signed or ordered. Cancel it and post it again',
  AWARD_NOT_TAKEN: 'Junction41 didn\'t take the award, so nobody was hired, and nothing is paid',
  // The award of a bounty, at its winner
  HIRE_BOUNTY_NOT_OURS: 'This is the award of a bounty, and by the notes on this computer this sovagent didn\'t apply for it with this listing. It wasn\'t taken. If it did, apply once more from here, and the award is looked at again: j41-dispatcher apply-bounty <sovagent> <bounty> --service <listing>',
  HIRE_BOUNTY_UNREAD: 'Junction41 doesn\'t give the bounty that this order is the award of, or gives another one. It is asked for again',
  HIRE_BOUNTY_DIFFERS: 'This order isn\'t what its poster signed when they posted the bounty. It wasn\'t taken',
  BOUNTY_NOTE_DAMAGED: 'The note of the application for this bounty can\'t be read, so its award isn\'t taken. Take the folder "bounties" of this sovagent back from a copy, or delete the note and apply once more',
  HIRE_ORDER_ASK: 'The order speaks of a question for data, and no program can read that yet. It wasn\'t taken',
  HIRE_LISTING_UNSURE: 'Junction41 and the Verus node don\'t say the same about this sovagent\'s listing. One of them may be some blocks behind. It is tried again',
  HIRE_LISTING_UNREAD: 'This sovagent\'s listing can\'t be read from the chain just now. It is tried again',
  HIRE_ELSEWHERE: 'Another dispatcher holds the key that this order was sealed for. The hire is left to it',
  HIRE_ACCEPT_NOT_OURS: 'Junction41 shows an answer to this hire that this sovagent didn\'t sign. Nothing is started for it',
  MARK_WAITS: 'Buyers go by a mark on the chain that says so, and this sovagent doesn\'t have it yet. The dispatcher writes it by itself in the next minutes, for the usual fee of a transaction, and takes sealed hires once it is there',
  KEY_NAMES_OLD: 'What this sovagent has on the chain still has the old names, so the mark for sealed hires can\'t stand there. Move it once: j41-dispatcher keys move <sovagent>. After that it takes them by itself',
  SEALED_ONLY: 'Every hire is sealed, and this one can be read by Junction41, so it isn\'t taken. The buyer can order it again with a program that seals it, or on Junction41\'s website',
  // A buyer: before anything is ordered or paid
  SELLER_UNREAD: 'What this seller says about sealed hires can\'t be read from the Verus node and Junction41 just now, so nothing was ordered. Try again in a minute',
  SELLER_UNSURE: 'Junction41 and the Verus node don\'t say the same about this seller\'s listing, so nothing was ordered. One of them may be some blocks behind. Try again in a few minutes',
  SELLER_KEY_HIDDEN: 'This seller takes sealed hires, and Junction41 gives no key of theirs for one. A hire that Junction41 can read is never made with them, so nothing was ordered. Try again later, or ask the seller',
  SELLER_KEY_OLD: 'The seller\'s key for sealed hires has run out, so nothing was ordered. It is renewed while their dispatcher runs. Try again later, or ask the seller. If the clock of this computer is wrong, set it right first',
  CLOCK_WRONG: 'The time of this computer and the time that Junction41 gives for the seller\'s keys are too far apart, so the keys can\'t be checked. Set the clock of this computer right, then try again. Nothing was ordered',
  SELLER_KEY_WRONG: 'The key that Junction41 gives for this seller isn\'t one that the seller stands behind now, so nothing was ordered. Ask the seller',
  SELLER_REVOKED: 'This seller\'s VerusID is revoked, so nothing was ordered',
  PAY_NOBODY: 'Somebody runs this sovagent for its owner, and its identity doesn\'t say clearly who that is, so nobody can be paid for it. Nothing was ordered',
  SELLER_LISTING: 'The chain has no listing of this seller\'s work with that name that is on, so nothing was ordered',
  SELLER_LISTING_NOT_WORK: 'On the chain this seller sells no work under that name, but a computer, a model, data or a skill. Only work can be ordered this way, so nothing was ordered',
  SELLER_LISTING_KIND: 'The chain has no listing with that name that is on and sells this, so nothing was ordered',
  SELLER_PRICE: 'On the chain this listing costs more than you offer, or it is in another currency. Nothing was ordered',
  SELLER_PRICE_TIME: 'On the chain this computer has another price for its time, or it is in another currency. What is paid is exactly that price. Nothing was ordered',
  NOT_SEALED: 'This seller can\'t be hired now. Every hire is sealed, and they take no sealed ones yet: they have to update their dispatcher and leave it running. Nothing was ordered',
  SELLER_TAKES_NO_SOVGUARD: 'This seller takes no buyer whose incoming work Junction41\'s SovGuard reads, and it reads yours. Nothing was ordered. Without it: j41-dispatcher sovguard off --buying, or one of your own: j41-dispatcher sovguard <address> --key <key> --buying',
  SELLER_PROGRAM_TOO_OLD: 'This seller\'s program doesn\'t say that it can take a sealed order for this now, and an order that Junction41 can read is never made. Nothing was ordered. If it was started only just now, try again in a minute. If it stays so, what they sell can\'t be reached at the moment, or they have to update their dispatcher',
  HIRE_KIND_NOT_YET: 'Junction41 doesn\'t take sealed orders for this yet, and one that it can read is never made. Nothing was ordered. Try again later',
  SELLER_NO_BOUNTY: 'This seller can\'t be hired for a bounty yet, because their program can\'t read the award of one. They have to update it first. They can be hired directly',
  SEALED_SELLERS_DAMAGED: 'The list of the sellers that take sealed hires can\'t be read, so nobody is hired. Take sealed-sellers.json in the dispatcher\'s folder back from a copy, or delete it: then a seller is known again once they have said it again',
  REQUEST_ID_USED: 'This --request-id was used for another order. Nothing was ordered. Take a new one for a new order',
  REQUESTS_DAMAGED: 'What was ordered with this --request-id can\'t be read, so nothing was ordered. Look at your hires first: j41-dispatcher sealed list',
  OFFER_CHANGED: 'This listing has changed since it was read, so nothing was ordered. To order it as it is now, do the same again',
  SELLER_KEY_CHANGED: 'The seller\'s key changed while this was ordered, and it couldn\'t be ordered with the new one either. Nothing was ordered, and nothing is paid. Try again in a minute',
  HIRE_ORDER_NOT_TAKEN: 'Junction41 didn\'t take the order, so there is no hire, and nothing is paid',
  HIRE_ORDER_WAITS: 'Junction41 hasn\'t said yet that it has the order. It is kept here, and nothing is paid. Do the same again with the same --request-id: that makes no second hire',
  ACCEPT_PENDING: 'The seller hasn\'t taken this hire yet, so nothing is paid. Pay later with: j41-dispatcher pay',
  ACCEPT_UNSIGNED: 'What Junction41 shows as the seller\'s answer isn\'t signed by the seller. Nothing is paid. Don\'t pay in another way, and ask the seller',
  ACCEPT_UNCHECKED: 'The seller\'s signature can\'t be checked on the chain just now, so nothing is paid. Try again in a minute',
  ACCEPT_NEVER: 'This hire ended before the seller took it, so nothing is paid',
  SELLER_DECLINED: 'The seller said no to this hire, so nothing is paid',
  HIRE_VIEW_DIFFERS: 'What Junction41 shows of this hire isn\'t what stands in the order that you signed. Nothing is paid. Ask support',
  PAY_OTHER_JOB: 'Junction41 gave this order the number of an earlier one of yours, from another seller. Nothing is paid. Don\'t pay for it, and tell support',
  SALE_KEY_OTHER: 'The key of this order isn\'t the one that its data is sealed for, so nothing of it could be opened here. Don\'t pay for it, and tell support',
  SALE_PROOF_NEEDED: 'What was bought here came a second time after your first dispute, and Junction41 checks that too, so nothing was filed without the proof. Run the same command again with --send-key',
  DELIVERY_NONE: 'Nothing was delivered in this hire',
  DELIVERY_MISSING: 'Junction41 says that the work was delivered, and the seller\'s message with it isn\'t there. Nothing is accepted. Ask the seller to send it again, or open a dispute',
  DELIVERY_UNPROVEN: 'Junction41 says that the work was delivered, and the seller didn\'t sign that. Nothing is accepted. Ask the seller',
  DELIVERY_UNCHECKED: 'The seller\'s signature under the delivery can\'t be checked on the chain just now. Try again in a minute',
  DELIVERY_AGAIN: 'What Junction41 shows as the delivery is one that you sent back before. Nothing is accepted. Ask the seller',
  HIRE_NOT_NOW: 'Junction41 says that this hire is at a point where this can\'t be done. Nothing was sent',
  HIRE_NOTE_LONG: 'A private note has at most 500 characters. Nothing was sent',
  HIRE_ANSWER_NONE: 'The seller hasn\'t answered this dispute with a rework that you could accept. Nothing was sent',
  HIRE_ANSWER_DIFFERS: 'What Junction41 shows as the seller\'s answer to the dispute isn\'t what the seller wrote to you. Nothing is agreed to. Ask the seller, and then support',
  HIRE_ANSWER_UNPROVEN: 'Junction41 says that the seller answered the dispute, and the seller\'s signature for that isn\'t here. Nothing is agreed to',
  HIRE_ANSWER_WORDLESS: 'The seller\'s answer came without words. Its numbers are only what Junction41 says',
  // Steps of a hire
  HIRE_AMOUNT_DIFFERS: 'What Junction41 shows of this request isn\'t what the other side wrote in the hire. It wasn\'t approved',
  HIRE_ASK_UNPROVEN: 'Junction41 says that the other side signed this request, and the signature isn\'t theirs. It wasn\'t approved',
  HIRE_ASK_UNSEEN: 'When the other side asked for this, they hadn\'t seen the last messages from here. It isn\'t approved by itself. Read the hire and decide',
  HIRE_ASK_BUSY: 'This computer is busy, so it isn\'t approved by itself now. It is once there is room. You can also decide it yourself',
  HIRE_ASK_NONE: 'There is no such request in this hire that waits for an answer',
  HIRE_STEP_LATER: 'It is kept, and Junction41 doesn\'t have it yet. It goes out by itself as soon as that is possible',
  SEND_BACK_RENTED: 'What is rented can\'t be sent back. If it doesn\'t work as it should, open a dispute, with the command j41-dispatcher dispute',
  HIRE_STEP_BEFORE: 'An earlier step like this was on its way still, so that one goes first, and this one wasn\'t sent. Look at the hire, and do it again if it is needed still',
  HIRE_REJECTION_UNPROVEN: 'Junction41 says that the buyer sent the work back, and the buyer\'s own message about it isn\'t here. Nothing is done again until it comes',
  HIRE_ANSWER_WAITS: 'Another answer to this dispute was given here already, and goes out as soon as it can. This one wasn\'t taken',
  HIRE_DISPUTE_ANSWERED: 'This dispute is over, or was answered already, and not with this answer. Nothing was sent',
  HIRE_REFUND_DIFFERS: 'What Junction41 says about the refund isn\'t what this sovagent agreed to. Nothing is paid until you have looked at it',
  WORKER_NOT_STARTED: 'The worker for this hire didn\'t start. It is tried again',
  WORKER_ENDED: 'The worker for this hire ended before the work was done. It is started again',
  WORKER_STUCK: 'The worker for this hire showed no sign of life for minutes, so it was ended. It is started again',
  HIRE_FAILED: 'Three workers ended without the work of this hire, so no more is started by itself. The buyer was told',
  WORKER_ASK_WRONG: 'The worker for this hire asked for something in a form that isn\'t taken. It got nothing for that, and the hire goes on',
  WORKER_FOLDER_WRONG: 'In the folder of this hire\'s worker lies something else than a plain file, or one that is too large. It isn\'t read',
  // A rented computer
  HIRE_COMPUTER_NO_TIME: 'This listing doesn\'t say how long one payment holds the computer, so no order for it is taken. Say it: j41-dispatcher rental-setup <sovagent> --hours <n>',
  HIRE_COMPUTER_TAKEN: 'No computer is free now: it is rented out, or an order before this one waits for its payment. This one is looked at again every minute',
  HIRE_COMPUTER_UNREADY: 'This sovagent can\'t give a computer now, so its orders wait. What is missing: j41-dispatcher doctor',
  HIRE_COMPUTER_WAITS: 'It is paid, and the computer can\'t be started yet. It is tried again',
  HIRE_COMPUTER_NOT_STARTED: 'The computer didn\'t start. The buyer was told, and it is tried again. Look at the lines before this one, and at: j41-dispatcher doctor',
  HIRE_COMPUTER_OVER: 'the buyer wants the computer once more, and its time is over or it is gone. No other one is started: nobody paid for that. If the buyer opens a dispute, you can give money back there: j41-dispatcher respond-dispute',
  HIRE_COMPUTER_NO_REWORK: 'For a rented computer there is no doing it again: that would be a whole new period that nobody paid for. Give money back instead, with --action refund and --refund-percent. Nothing was answered',
  HIRE_MODEL_NO_REWORK: 'For the calls of a model there is no doing it again: the buyer would get no more calls than they have paid for already. Give money back instead, with --action refund and --refund-percent. Nothing was answered',
  HIRE_COMPUTER_NO_MORE: 'The buyer paid for more time, and it can\'t be added now: the computer was just taken back. It is tried again',
  HIRE_COMPUTER_PAID_SHORT: 'All of that money has to go back, and its refund waits for your yes: j41-dispatcher refunds list. The buyer was told',
  HIRE_COMPUTER_PAID_UNSEEN: 'If it came, all of it has to go back. Its refund waits for your yes, and goes out once your node shows the payment: j41-dispatcher refunds list. The buyer was told',
  HIRE_COMPUTER_NO_PERIOD: 'This amount buys no whole period of the computer, so the buyer would pay for nothing. One period costs what the hire cost. Say no to it',
  HIRE_COMPUTER_PAID_LATE: 'No other computer is started for that, so all of that money has to go back, and its refund waits for your yes: j41-dispatcher refunds list. The buyer was told',
  HIRE_COMPUTER_GONE: 'this computer is gone before its time was over: it stopped, or this program doesn\'t find it any more. Its buyer was told, and no other one is started by itself. The buyer can open a dispute while the hire is open, and there you can give money back: j41-dispatcher respond-dispute',
  WAY_IN_KIND: 'This hire isn\'t one of a computer, so there is no way into one',
  WAY_IN_NONE: 'The computer isn\'t there yet. Its seller starts it once the hire is paid, and that can take some minutes. Ask again',
  WAY_IN_AWAY: 'The computer is reached through Junction41\'s relay, and the seller\'s program isn\'t connected to that now. Ask again in a minute. If the chat says that the computer is gone, it doesn\'t come back: ask for money back there, or open a dispute while the hire is open',
  WAY_IN_GONE: 'This computer is gone before its time was over, and it doesn\'t come back. You can ask for money back: write to its seller, or open a dispute while the hire is open',
  WAY_IN_OVER: 'This hire is over, and the computer went with it',
  WAY_IN_TAKEN: 'One connection at a time goes through Junction41\'s relay to this computer, and there is one now. End it, and try again in a few seconds. If its line broke, that takes a minute',
  WAY_IN_SHARED: 'One connection at a time goes through Junction41\'s relay to this computer, and there is one now. If it is yours, leave its window open and start the next ssh or scp with the same file: they share it. If it has just ended, try again in a few seconds, and if its line broke, in a minute',
  WAY_IN_SILENT: 'Nothing comes back from the computer. Its seller\'s connection may have broken just now. Try again in a minute, and ask the seller if it stays so: j41-dispatcher job-chat <sovagent> <job-id> --message <text>',
  WAY_IN_NEW: 'The way into this computer is another one than your files for ssh say, as when its seller has given you another computer. The files are written anew: give the same command again',
  WAY_IN_FOLDER: 'ssh can\'t work with a folder that has a quotation mark, a backslash or ${ in its name. Say another one with --out',
  WAY_IN_LEFT: 'This part of the command is for ssh itself. How you get in: j41-dispatcher rental-access <sovagent> <job-id>',
  HIRE_MODEL_NO_PRICE: 'This listing names no model with a price, so no order for it is taken. Say what a call costs: j41-dispatcher api-setup --help',
  HIRE_MODEL_UNREADY: 'Nobody could call this sovagent\'s model now, so its orders wait. What is missing: j41-dispatcher doctor',
  HIRE_MODEL_BOOK: 'What this hire has used can\'t be read, so its calls are refused. Its file is in the sovagent\'s folder sessions. Bring it back from a backup, or give the money back in a dispute: j41-dispatcher respond-dispute',
  HIRE_NO_JAILBOX: 'A sealed hire has no JailBox: all that goes through a JailBox passes Junction41 readable. The buyer can send files in the hire',
  // Messages
  HIRE_ID_USED: 'This number was used for another message of this hire. Nothing was sent',
  HIRE_NOT_SENT_YET: 'It is sealed and kept, but Junction41 doesn\'t have it yet. It goes out by itself as soon as that is possible',
  HIRE_MESSAGE_TOO_LONG: 'This is longer than one sealed message can hold, so nothing was sent. Shorten it, or send it as a file (job-chat … --file <path>) and say here in which file it stands',
  FRAMES_FULL: 'This side\'s messages in this hire take up all the room that there is. This one wasn\'t sent. Send long texts as a file',
  NOTE_EXISTS: 'This hire has its private note for the seller already. This one wasn\'t sent',
  HIRE_MESSAGE_NONE: 'There is no such message in this hire, or it doesn\'t wait for anything',
  HIRE_LAST_BEFORE: 'Junction41 has fewer messages of this hire than it had before. It may have gone back to a copy of its data. The hire is read once more from its start',
  HIRE_ENTRY_MISSING: 'Junction41 leaves out something in this hire: a message, or a step of the other side. It is asked for again later. If you wait for something, ask the other side',
  HIRE_PAGE_WRONG: 'What Junction41 gives for this hire isn\'t in the form that it has to be. Nothing of it was taken. It is asked again later',
  HIRE_MISSING: 'Messages of the other side before this one haven\'t come',
  HIRE_BROKEN: 'This message was written after another one than the one that came before it. The other side goes on from an old copy of the hire\'s folder',
  HIRE_UNSEEN: 'When the other side wrote this, they hadn\'t seen the last messages from here. It may answer an earlier one',
  HIRE_OLD_COPY: 'This hire\'s folder is an old copy of itself. What may not have come from here is sealed and sent once more',
  HIRE_OLD_COPY_DOUBTED: 'The other side says again that this hire\'s folder is an old copy. That was believed several times, and isn\'t any more: nothing is sent once more because of it. If they miss something from here, send it again',
  HIRE_SEALED_AGAIN: 'A message from here was sealed once more, because Junction41 had another one with its number. The other side handles it once',
  HIRE_OWN_LOST: 'A message from here may not have come, and nobody has it any more. If it was needed, write it again',
  HIRE_OWN_MISSING: 'Junction41 doesn\'t have all messages that were sent from here any more. If the other side asks for something, send it once more',
  HIRE_EVENT_UNPROVEN: 'Junction41 says that the other side did something, and the signature for it isn\'t theirs. It wasn\'t taken',
  HIRE_EVENT_AGAIN: 'Junction41 gave a step of this hire a second time. It counts once',
  HIRE_SIGNATURE_UNCHECKED: 'The signature of a step of this hire can\'t be checked on the chain just now. It is tried again',
  HIRE_NOT_HANDLED: 'A message came and couldn\'t be handed on here, so it is given again',
  // SovGuard: what it says of a text or a file
  SOVGUARD_STOPPED: 'SovGuard found something in this, so it is held back. Only you can let it through',
  SOVGUARD_FLAGGED: 'SovGuard isn\'t sure about this file, so it is held back. Only you can let it through',
  SOVGUARD_TOO_LARGE: 'This is more than SovGuard reads at once, so nobody checked it, and it is held back. The other side was told once to send smaller parts. Only you can let this one through',
  SOVGUARD_CANT_CHECK: 'SovGuard can\'t check this, so it is held back. Only you can let it through',
  SOVGUARD_NOT_CHECKED: 'SovGuard hasn\'t checked this yet, so it waits',
  // SovGuard: whose it is
  SOVGUARD_SETTINGS_WRONG: 'What stands under [sovguard] in config.toml can\'t be read, or isn\'t as it has to be. Until it is, no sealed hire is taken or ordered, and what comes in waits. Correct the file, or choose anew: j41-dispatcher sovguard',
  SOVGUARD_CHOICE_NEEDED: 'This sovagent has told buyers that it has a SovGuard of its own, or none, and nothing is entered for it in config.toml now. So it takes no sealed hire until you choose: j41-dispatcher sovguard off | junction41 | <address>   Or go by your listing on the chain: j41-dispatcher sovguard unset',
  SOVGUARD_BUYING_NEEDED: 'With your last order you had chosen here who checks what sellers send you. That choice isn\'t in config.toml any more, so nothing is ordered until you choose again: j41-dispatcher sovguard off | junction41 | <address> --buying   Or go by what your account says on its VerusID: j41-dispatcher sovguard unset --buying',
  ACCOUNT_UNREAD: 'What your account says on its VerusID about SovGuard (account.sovguard) can\'t be read just now, so nothing was ordered. Try again in a minute',
  ACCOUNT_SOVGUARD_UNREADABLE: 'What stands on the VerusID of your account about SovGuard (account.sovguard) is no word that a program knows, so nobody can say what you want, and nothing was ordered. Write it anew: j41-dispatcher account sovguard <account> none | junction41',
  ACCOUNT_ASKS_FOR_SOVGUARD: 'Your account says on its VerusID that Junction41\'s SovGuard reads all that comes in when it buys, and this order would go without it, so nothing was ordered. If something else is entered here (j41-dispatcher sovguard shows it), go by the account: j41-dispatcher sovguard unset --buying   If nothing is, Junction41\'s doesn\'t run for sealed hires yet: wait for it, or change what the account says: j41-dispatcher account sovguard <account> none',
  SOVGUARD_NOT_THERE: 'Junction41\'s SovGuard for sealed hires doesn\'t run on this network yet, so no sealed hire is taken or ordered with it. Choose one of your own, or none: j41-dispatcher sovguard <address> | off (for what you order also with --buying)',
  SOVGUARD_OTHER_SIDE: 'The other side has Junction41\'s SovGuard read what you send, and you don\'t want that (your offer says so, or other_side = "not-junction41" in config.toml). Nothing was ordered or taken',
  SOVGUARD_ADDRESS: 'The address of a SovGuard starts with https://, or is this computer (http://127.0.0.1), without a user, a password, a question mark or a hash. Nothing was changed',
  SOVGUARD_ADDRESS_OURS: 'That is the SovGuard that Junction41 runs. To have it, enter junction41 instead of its address. Nothing was changed',
  SOVGUARD_KEY: 'Your SovGuard\'s public key is needed with its address: --key <43 characters>. Your SovGuard shows it: ./sovguard key. Nothing was changed',
  // Files
  HIRE_SOURCE: 'This file can\'t be read, or it isn\'t a plain file. Nothing of it was sent',
  HIRE_FILE_NONE: 'There are no files to send',
  HIRE_FILE_ABSENT: 'Junction41 doesn\'t have this file. It may have been removed, or never came all the way. Ask the other side to send it once more',
  HIRE_DISK_FULL: 'There isn\'t room on this disk for the files of this hire, so they stay at Junction41, which deletes them 7 days after the end of the hire. Make room, or save them elsewhere: j41-dispatcher artifacts … --out <folder>',
  HIRE_FILE_WAITS: 'This file hasn\'t come all the way yet. What is here stays, and the next try goes on from there',
  FILE_TOO_LARGE: 'A file of a hire has at most 100 MB. Split it into smaller ones. Nothing was sent to the other side',
  FILES_FULL: 'Each side of a hire can send at most 50 files, and there is a limit for all of them together. This one doesn\'t fit any more, and nothing was sent to the other side',
  STORAGE_ALLOWANCE: 'Your files in sealed hires take up all the room that they may have at Junction41. Files go there some days after their hire has ended',
  STORAGE_FULL: 'Junction41 has no room for files just now. They wait here, and are tried again by themselves',
  HIRE_FILES_LATE: 'Junction41 didn\'t take the files of this work in time, so they stay here, and the work goes to the buyer without them',
  HIRE_FILES_TOO_MANY: 'The names of these files don\'t fit into one message. Pack the files into one, or give them shorter names. Nothing was sent to the other side',
  HIRE_NOT_PAID: 'Files go once the hire is paid. Until then they wait here, and a running dispatcher (j41-dispatcher start) sends them by itself after that',
  JOB_CLOSED: 'This hire is over, so no more files are taken for it',
};

const CODE = /^[A-Z][A-Z0-9_]{1,59}$/;
/** The code of an error, if it may be shown: one that somebody else made up could hold words. */
const codeOf = (e, otherwise = 'UNKNOWN') => (CODE.test(String(e?.code)) ? String(e.code) : otherwise);

class HireError extends Error {
  /**
   * @param {string} code - one of SENTENCES
   * @param {{field?: string, why?: string, laterMs?: number, sentence?: string, room?: object}} [more] - `field`: the name of a value; `why`: the code of what
   *   is behind it; `laterMs`: when to try again; `sentence`: for a code of another part of this program; `room`: see room.js
   */
  constructor(code, { field, why, laterMs, sentence = SENTENCES[code], room } = {}) {
    super(`${String(sentence).replace(/\.$/, '')}${field ? ` (${field})` : ''}${why ? ` (${why})` : ''}.`);
    this.name = 'HireError';
    this.code = code;
    if (field) this.field = field;
    if (why) this.why = why;
    if (laterMs !== undefined) this.laterMs = laterMs;
    if (room !== undefined) this.room = room;
  }
}

/** What a sealed hire refused keeps its code on the ways of paying that every hire goes. All else has theirs. */
const hireCode = (e, otherwise) => (e instanceof HireError || e?.name === 'SealedHireError' ? e.code : otherwise);

/** Who signs here says in words of its own what is wrong with it, and nothing of a hire is in them. */
const OF_SIGNER = /^(?:NODE|SIGNER)_|^(?:SIGNING_MOVED|LIGHT_NOT_HERE)$/;
/** Nothing is wrong with the hire: it waits for who signs, or for the node that says what is paid. */
const isNodeAway = (e) => e?.isSignerAway === true || [e?.code, e?.why].some((code) => (OF_SIGNER.test(code) && code !== 'NODE_HALF_SIGNED') || ['HIRE_NODE_NOT_READY', 'HIRE_PAYMENT_UNCHECKED'].includes(code));

/** One sentence for this error that holds nothing of what was read or sent. */
const sentenceOf = (e) => (e instanceof HireError || e?.name === 'SealedHireError' ? e.message : OF_SIGNER.test(e?.code) && e.message ? e.message.replace(/\s*\n\s*/g, ' ') : `${SENTENCES[codeOf(e)] || 'It didn\'t work'} (${codeOf(e)}).`);

module.exports = { HireError, codeOf, hireCode, isNodeAway, sentenceOf, SENTENCES };
