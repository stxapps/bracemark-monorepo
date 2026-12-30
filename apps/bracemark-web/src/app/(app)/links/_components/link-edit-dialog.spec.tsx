/**
 * @jest-environment jsdom
 */
// An editor can go away without being closed (Back, or Settings while a relock has it
// hidden), and the typing in it must be there the next time that link is edited. Each way to
// get this wrong is silent: the note is simply gone, or an old one is saved over a newer
// link. What is pinned is what comes back and what must not; the lock itself, and the picked
// image as bytes a browser paints, are LINK-DRAFT-WEB-001's and LOCK-AUTORELOCK-WEB-001's.
import { act, fireEvent, render, screen } from '@testing-library/react';

import { type LinkView } from '@stxapps/web-react';

import { LinkEditDialog } from './link-edit-dialog';

import { LinkEditDraftsProvider } from '@/contexts/link-edit-drafts-provider';

const mockUpdate = jest.fn();
let mockEditing: { link: LinkView } | null = null;
const mockCloseEditor = jest.fn(() => {
  mockEditing = null;
});

jest.mock('@stxapps/web-react', () => ({
  linkIdOf: (link: LinkView) => link.path,
  readExtraction: jest.fn(),
  readFileBytes: jest.fn(),
  resizeImage: jest.fn(),
  useLinkMutations: () => ({ update: mockUpdate, saveCustomImage: jest.fn() }),
  useObjectUrl: () => undefined,
  useUnsavedDraft: () => undefined,
}));
jest.mock('dexie-react-hooks', () => ({ useLiveQuery: () => undefined }));
jest.mock('@stxapps/web-ui/components/links/list-select', () => ({ ListSelect: () => null }));
jest.mock('@stxapps/web-ui/components/links/tags-field', () => ({ TagsField: () => null }));
jest.mock('../_contexts/view-state-provider', () => ({
  useLinksViewState: () => ({
    editing: mockEditing,
    editorHidden: false,
    closeEditor: mockCloseEditor,
  }),
}));

const link = (path: string, fields: Partial<LinkView> = {}) =>
  ({ path, url: `https://${path}.example/`, listId: 'l', tagIds: [], ...fields }) as LinkView;

const RESTORED = /unsaved changes from before/;
const field = (name: string) => screen.getByRole<HTMLInputElement>('textbox', { name });
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });

// The provider stays while the page under it comes and goes, as in the (app) layout.
const tree = () => (
  <LinkEditDraftsProvider>
    <LinkEditDialog />
  </LinkEditDraftsProvider>
);
function mount() {
  const view = render(tree());
  return {
    edit(next: LinkView | null) {
      mockEditing = next && { link: next };
      view.rerender(tree());
    },
    async press(name: string) {
      await act(async () => void fireEvent.click(screen.getByRole('button', { name })));
      view.rerender(tree());
    },
  };
}

beforeEach(() => {
  mockEditing = null;
  mockUpdate.mockReset().mockResolvedValue(undefined);
});

it('puts a draft back after its editor went away, and says so', () => {
  const page = mount();
  page.edit(link('a'));
  expect(screen.queryByText(RESTORED)).toBeNull();
  type('Note', 'half a thought');

  page.edit(null);
  page.edit(link('a'));
  expect(field('Note').value).toBe('half a thought');
  expect(screen.getByText(RESTORED)).toBeTruthy();
});

it('keeps it while another link is edited, and shows it on neither the other nor twice', () => {
  const page = mount();
  page.edit(link('a'));
  type('Note', 'half a thought');

  page.edit(link('b'));
  expect(field('Note').value).toBe('');
  expect(screen.queryByText(RESTORED)).toBeNull();

  page.edit(link('a'));
  expect(field('Note').value).toBe('half a thought');
});

// The link moved on while the draft waited. The untouched title is the link's; restored with
// the draft, Save would write the old one back over another device's edit.
it('puts back only what was changed', async () => {
  const page = mount();
  page.edit(link('a', { customTitle: 'Old title' }));
  type('Note', 'half a thought');
  page.edit(null);

  const newer = link('a', { customTitle: 'Newer title' });
  page.edit(newer);
  expect(field('Title').value).toBe('Newer title');
  await page.press('Save');
  expect(mockUpdate).toHaveBeenCalledWith(newer, { note: 'half a thought' });
});

// A cleared field is a change like any other, and an empty string is easy to drop.
it('puts back a field that was emptied', () => {
  const page = mount();
  page.edit(link('a', { note: 'an old note' }));
  type('Note', '');
  page.edit(null);
  page.edit(link('a', { note: 'an old note' }));
  expect(field('Note').value).toBe('');
});

it.each(['Cancel', 'Close', 'Save'])('is over after %s', async (button) => {
  const page = mount();
  page.edit(link('a'));
  type('Note', 'half a thought');
  await page.press(button);
  expect(screen.queryByRole('dialog')).toBeNull();

  page.edit(link('a'));
  expect(field('Note').value).toBe('');
});

it('is kept when Save fails', async () => {
  mockUpdate.mockRejectedValue(new Error('closed'));
  const page = mount();
  page.edit(link('a'));
  type('Note', 'half a thought');
  await page.press('Save');
  page.edit(null);
  page.edit(link('a'));
  expect(field('Note').value).toBe('half a thought');
});

it('keeps nothing once the typing is undone', () => {
  const page = mount();
  page.edit(link('a'));
  type('Note', 'half a thought');
  type('Note', '');
  page.edit(null);
  page.edit(link('a'));
  expect(screen.queryByText(RESTORED)).toBeNull();
});
