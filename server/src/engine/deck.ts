import { randomInt } from 'node:crypto';
import { createStandardDeck } from '@gto/shared';
import type { CardCode } from '@gto/shared';

export class Deck {
  private cards: CardCode[];
  private cursor = 0;

  constructor(presetCards?: CardCode[]) {
    if (presetCards) {
      this.cards = [...presetCards];
    } else {
      this.cards = createStandardDeck();
      this.shuffle();
    }
  }

  /** Cryptographically secure Fisher-Yates shuffle using crypto.randomInt. */
  shuffle(): void {
    for (let i = this.cards.length - 1; i > 0; i--) {
      const j = randomInt(0, i + 1);
      const tmp = this.cards[i];
      this.cards[i] = this.cards[j];
      this.cards[j] = tmp;
    }
    this.cursor = 0;
  }

  dealOne(): CardCode {
    if (this.cursor >= this.cards.length) {
      throw new Error('Deck exhausted: no cards remaining');
    }
    return this.cards[this.cursor++];
  }

  burn(): CardCode {
    return this.dealOne();
  }

  remaining(): number {
    return this.cards.length - this.cursor;
  }
}
