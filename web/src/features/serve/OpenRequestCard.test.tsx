import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { OpenRequestCardModel } from './board';
import { OpenRequestCard } from './OpenRequestCard';

const card: OpenRequestCardModel = {
  id: 'r1',
  category: 'FOOD',
  title: 'Groceries for two days',
  meta: 'Food, opened 12 minutes ago',
  widened: false,
  neededBy: null,
};

const show = (model: OpenRequestCardModel) =>
  render(
    <ul>
      <OpenRequestCard card={model} taking={false} disabled={false} onTake={() => undefined} />
    </ul>,
  );

describe('OpenRequestCard', () => {
  it('shows when the help is needed under the meta line', () => {
    show({ ...card, neededBy: 'Thu 24 Dec, morning' });
    expect(screen.getByText('Needed by Thu 24 Dec, morning')).toBeInTheDocument();
  });

  it('shows no needed-by line when there is none', () => {
    show(card);
    expect(screen.queryByText(/Needed by/)).not.toBeInTheDocument();
  });
});
