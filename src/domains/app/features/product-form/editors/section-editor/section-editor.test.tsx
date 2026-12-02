/**
 * SectionEditor.test.tsx
 */

import React from 'react';
import {
  render,
  screen,
  fireEvent,
  act,
  cleanup,
  waitFor,
} from '@testing-library/react';
import '@testing-library/jest-dom';

// ── 1) MOCK react-redux ───────────────────────────────────────────
jest.mock('react-redux', () => ({
  __esModule: true,
  useDispatch: jest.fn(),
  useSelector: jest.fn(),
}));
import { useDispatch, useSelector } from 'react-redux';

// ── 2) MOCK selectors / store thunks with UPDATED PATHS ────────────
jest.mock('@store/auth-store', () => ({
  __esModule: true,
  selectAuthUser: jest.fn(),
}));
import { selectAuthUser } from 'core/store/auth-store';

jest.mock('@store/product-store', () => ({
  __esModule: true,
  createProductSection: jest.fn(),
  deleteProductSection: jest.fn(),
  uploadDownloadSectionFile: jest.fn(),
  deleteDownloadSectionFile: jest.fn(),
}));
import {
  createProductSection,
  deleteDownloadSectionFile,
  deleteProductSection,
  uploadDownloadSectionFile,
} from 'core/store/product-store';

type FakeDownloadUploadAction = { meta: { arg: { file: File } } };

// ── 3) MOCK shared UI barrel used by SectionEditor ─────────────────
jest.mock('@shared/ui', () => ({
  __esModule: true,
  // Minimal Button – we only care about the Remove button
  Button: ({
    children,
    onClick,
    type,
  }: {
    children: React.ReactNode;
    onClick?: () => void;
    type?: 'button' | 'submit';
  }) => (
    <button
      data-testid={
        typeof children === 'string' &&
        children.toLowerCase().includes('remove')
          ? 'btn-remove'
          : 'btn-generic'
      }
      type={type ?? 'button'}
      onClick={onClick}
    >
      {children}
    </button>
  ),
  Icon: () => <span data-testid="icon" />,
  StatusBadge: ({ label }: { label: string }) => <span>{label}</span>,
  // Simple ExpansionPanel stub that just renders header + children
  ExpansionPanel: ({
    header,
    children,
  }: {
    header: React.ReactNode;
    children: React.ReactNode;
  }) => (
    <div data-testid="expansion-panel">
      <div>{header}</div>
      <div>{children}</div>
    </div>
  ),
  // Simple textarea stub
  Textarea: ({
    value,
    onChange,
    ...rest
  }: {
    value?: string;
    onChange?: (e: React.ChangeEvent<HTMLTextAreaElement>) => void;
  }) => (
    <textarea
      data-testid="section-description"
      value={value}
      onChange={onChange}
      {...rest}
    />
  ),
  // UppyFileUploader stub
  UppyFileUploader: ({
    onFilesChange,
  }: {
    onFilesChange: (files: File[]) => void;
  }) => (
    <button
      data-testid="file-uploader"
      onClick={() =>
        onFilesChange(
          (
            globalThis as typeof globalThis & {
              __sectionEditorUploaderFiles?: File[];
            }
          ).__sectionEditorUploaderFiles ?? [
            new File(['dummy'], 'dummy.txt', { type: 'text/plain' }),
          ],
        )
      }
    >
      Upload File
    </button>
  ),
}));

// ── 4) MOCK EditableTitle (local import) ───────────────────────────
jest.mock('../editable-title', () => ({
  __esModule: true,
  EditableTitle: ({
    value,
    onChange,
    placeholder,
  }: {
    value?: string;
    placeholder?: string;
    onChange: (value: string) => void;
  }) => (
    <input
      data-testid="editable-title"
      value={value ?? ''}
      placeholder={placeholder}
      onChange={(e) => onChange((e.target as HTMLInputElement).value ?? '')}
    />
  ),
}));

// ── 5) MOCK CourseLessons (same relative path as component) ────────
jest.mock('../../course-lessons/course-lessons.component', () => ({
  __esModule: true,
  default: ({ sectionId, lessons }: { sectionId: string; lessons: any[] }) => (
    <div data-testid="course-lessons">
      Lessons: {sectionId}, count={lessons.length}
    </div>
  ),
}));

// ── 6) MOCK autosave hook ──────────────────────────────────────────
jest.mock('@features/product-form/hooks', () => ({
  __esModule: true,
  useSectionAutosave: () => ({
    isAutosaving: false,
    lastSavedAt: null,
  }),
}));

// ── 7) IMPORT component & types ────────────────────────────────────
import SectionEditor from './section-editor.component';
import { SectionDraft } from 'domains/app/features/product-form/models';

// ── 8) TESTS ───────────────────────────────────────────────────────
describe('<SectionEditor />', () => {
  afterEach(() => {
    cleanup();
    delete (
      globalThis as typeof globalThis & {
        __sectionEditorUploaderFiles?: File[];
      }
    ).__sectionEditorUploaderFiles;
  });

  const mockedUseDispatch = useDispatch as jest.MockedFunction<
    typeof useDispatch
  >;
  const mockedUseSelector = useSelector as jest.MockedFunction<
    typeof useSelector
  >;
  const mockedCreateSection = createProductSection as jest.MockedFunction<
    typeof createProductSection
  >;
  const mockedDeleteSection = deleteProductSection as jest.MockedFunction<
    typeof deleteProductSection
  >;
  const mockedDeleteUploadedFile =
    deleteDownloadSectionFile as jest.MockedFunction<
      typeof deleteDownloadSectionFile
    >;
  const mockedUploadSectionFile =
    uploadDownloadSectionFile as jest.MockedFunction<
      typeof uploadDownloadSectionFile
    >;

  let fakeDispatch: jest.Mock<any, any>;
  let removeParentMock: jest.Mock<any, any>;
  let changeParentMock: jest.Mock<any, any>;

  const baseSection: SectionDraft = {
    // shape doesn’t need to be perfect at runtime
    id: '',
    title: '',
    description: '',
    position: 0,
    lessons: [],
    files: [],
  };

  beforeEach(() => {
    jest.clearAllMocks();

    fakeDispatch = jest.fn((action: any) => ({
      unwrap: () =>
        Promise.resolve({
          ...action?.payload,
          id: 'section-xyz',
          title: action?.payload?.title,
          description: action?.payload?.description,
        }),
    }));
    mockedUseDispatch.mockReturnValue(fakeDispatch as any);

    mockedUseSelector.mockImplementation((selector: any) => {
      if (selector === selectAuthUser) {
        return { id: 'user-123' };
      }
      return undefined;
    });

    mockedCreateSection.mockReset();
    mockedDeleteSection.mockReset();
    mockedDeleteUploadedFile.mockReset();
    mockedUploadSectionFile.mockReset();

    removeParentMock = jest.fn();
    changeParentMock = jest.fn();
  });

  // --- Removing a new (unsaved) section ----------------------------
  it('removes a new (unsaved) section after confirmation', () => {
    render(
      <SectionEditor
        index={5}
        section={{ ...baseSection }} // id = ''
        productType="COURSE"
        showRemoveButton={true}
        productId="pid-1"
        onRemove={removeParentMock}
        onChange={changeParentMock}
      />,
    );

    const removeBtn = screen.getByRole('button', { name: /^delete$/i });
    expect(removeBtn).toBeInTheDocument();

    fireEvent.click(removeBtn);
    fireEvent.click(screen.getByRole('button', { name: /delete section/i }));

    expect(mockedDeleteSection).not.toHaveBeenCalled();
    expect(removeParentMock).toHaveBeenCalledWith(5);
  });

  // --- Removing an existing section through the confirmed parent callback ---
  it('requests confirmed removal for an existing section without dispatching section deletion itself', async () => {
    const existing: SectionDraft = {
      id: 'to-remove',
      title: 'Title',
      description: 'Desc',
      position: 8,
      lessons: [],
      files: [],
    };

    render(
      <SectionEditor
        index={7}
        section={existing}
        productType="COURSE"
        showRemoveButton={true}
        productId="pid-1"
        onRemove={removeParentMock}
        onChange={changeParentMock}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^delete$/i }));
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /delete section/i }));
    });

    expect(mockedDeleteSection).not.toHaveBeenCalled();
    expect(fakeDispatch).not.toHaveBeenCalled();
    expect(removeParentMock).toHaveBeenCalledWith(7);
  });

  it('merges uploaded files against the latest section state when uploads resolve out of order', async () => {
    const uploadSection: SectionDraft = {
      id: 'section-download',
      title: 'Assets',
      description: '',
      position: 0,
      lessons: [],
      files: [],
    };
    const firstFile = new File(['first'], 'first.txt', {
      type: 'text/plain',
    });
    const secondFile = new File(['second'], 'second.txt', {
      type: 'text/plain',
    });

    (
      globalThis as typeof globalThis & {
        __sectionEditorUploaderFiles?: File[];
      }
    ).__sectionEditorUploaderFiles = [firstFile, secondFile];

    mockedUploadSectionFile.mockImplementation(
      ({ file }: { file: File }) =>
        ({
          meta: {
            arg: {
              file,
            },
          },
        }) as any,
    );

    let resolveFirstUpload: ((value: unknown) => void) | undefined;
    let resolveSecondUpload: ((value: unknown) => void) | undefined;

    fakeDispatch.mockImplementation((action: any) => ({
      unwrap: () =>
        new Promise((resolve) => {
          const fileName = action?.meta?.arg?.file?.name;

          if (fileName === 'first.txt') {
            resolveFirstUpload = resolve;
            return;
          }

          if (fileName === 'second.txt') {
            resolveSecondUpload = resolve;
            return;
          }

          resolve({});
        }),
    }));

    render(
      <SectionEditor
        index={0}
        section={uploadSection}
        productType="DOWNLOAD"
        showRemoveButton={true}
        productId="product-download"
        onRemove={removeParentMock}
        onChange={changeParentMock}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('file-uploader'));
    });

    expect(mockedUploadSectionFile).toHaveBeenCalledTimes(2);
    expect(resolveFirstUpload).toBeDefined();
    expect(resolveSecondUpload).toBeDefined();

    await act(async () => {
      resolveSecondUpload?.({
        file: {
          id: 'file-2',
          name: 'second.txt',
        },
      });
      await Promise.resolve();
    });

    expect(changeParentMock).toHaveBeenLastCalledWith(
      0,
      expect.objectContaining({
        files: [expect.objectContaining({ id: 'file-2' })],
      }),
    );

    await act(async () => {
      resolveFirstUpload?.({
        file: {
          id: 'file-1',
          name: 'first.txt',
        },
      });
      await Promise.resolve();
    });

    const finalSection =
      changeParentMock.mock.calls[changeParentMock.mock.calls.length - 1]?.[1];

    expect(finalSection.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'file-1' }),
        expect.objectContaining({ id: 'file-2' }),
      ]),
    );
    expect(finalSection.files).toHaveLength(2);
  });

  it('deduplicates the same Download selection until the editor remounts', async () => {
    const selection = () => new File(['fixture'], 'deduplicated.txt', {
      type: 'text/plain', lastModified: 12345,
    });
    const uploader = globalThis as typeof globalThis & { __sectionEditorUploaderFiles?: File[] };
    mockedUploadSectionFile.mockImplementation(({ file }) => ({
      meta: { arg: { file } },
    }) as unknown as ReturnType<typeof uploadDownloadSectionFile>);
    let nextId = 0;
    fakeDispatch.mockImplementation((action: FakeDownloadUploadAction) => ({
      unwrap: async () => ({ file: { id: `file-${++nextId}`, fileName: action.meta.arg.file.name } }),
    }));
    const element = (section: SectionDraft) => (
      <SectionEditor index={0} section={section} productType="DOWNLOAD" productId="product-download"
        onRemove={removeParentMock} onChange={changeParentMock} />
    );
    const section = { ...baseSection, id: 'section-download' };
    const firstView = render(element(section));
    for (let attempt = 0; attempt < 2; attempt++) {
      uploader.__sectionEditorUploaderFiles = [selection()];
      await act(async () => { fireEvent.click(screen.getByTestId('file-uploader')); });
    }
    expect(mockedUploadSectionFile).toHaveBeenCalledTimes(1);
    expect(changeParentMock).toHaveBeenCalledTimes(1);
    const saved = changeParentMock.mock.calls[0][1];
    expect(saved.files).toEqual([expect.objectContaining({ id: 'file-1' })]);
    firstView.unmount();

    render(element(saved));
    uploader.__sectionEditorUploaderFiles = [selection()];
    await act(async () => { fireEvent.click(screen.getByTestId('file-uploader')); });
    expect(mockedUploadSectionFile).toHaveBeenCalledTimes(2);
    expect(changeParentMock).toHaveBeenLastCalledWith(0, expect.objectContaining({
      files: [expect.objectContaining({ id: 'file-1' }), expect.objectContaining({ id: 'file-2' })],
    }));
  });

  it('clears the failed file upload alert after its confirmed retry succeeds', async () => {
    const uploadSection: SectionDraft = {
      id: 'section-download',
      title: 'Assets',
      description: '',
      position: 0,
      lessons: [],
      files: [],
    };
    const file = new File(['asset'], 'retry.txt', { type: 'text/plain' });
    (
      globalThis as typeof globalThis & {
        __sectionEditorUploaderFiles?: File[];
      }
    ).__sectionEditorUploaderFiles = [file];
    mockedUploadSectionFile.mockImplementation(
      ({ file: uploadFile }: { file: File }) =>
        ({ meta: { arg: { file: uploadFile } } }) as unknown as ReturnType<
          typeof uploadDownloadSectionFile
        >,
    );
    let uploadAttempt = 0;
    fakeDispatch.mockImplementation((action: FakeDownloadUploadAction) => ({
      unwrap: () => {
        uploadAttempt += 1;
        if (uploadAttempt === 1) {
          return Promise.reject('Presign failed. Try again.');
        }
        return Promise.resolve({
          file: {
            id: 'confirmed-file',
            fileName: action.meta.arg.file.name,
            fileType: action.meta.arg.file.type,
            size: action.meta.arg.file.size,
          },
        });
      },
    }));

    render(
      <SectionEditor
        index={0}
        section={uploadSection}
        productType="DOWNLOAD"
        productId="product-download"
        onRemove={removeParentMock}
        onChange={changeParentMock}
      />,
    );
    const uploader = screen.getByTestId('file-uploader');

    await act(async () => {
      fireEvent.click(uploader);
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('Presign failed');

    await act(async () => {
      fireEvent.click(uploader);
    });

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(changeParentMock).toHaveBeenLastCalledWith(
        0,
        expect.objectContaining({
          files: [expect.objectContaining({ id: 'confirmed-file' })],
        }),
      );
    });
    expect(uploadAttempt).toBe(2);
  });

  it('does not let an older success clear a newer file upload failure', async () => {
    const uploadSection: SectionDraft = {
      id: 'section-download',
      title: 'Assets',
      description: '',
      position: 0,
      lessons: [],
      files: [],
    };
    const olderFile = new File(['older'], 'older.txt', { type: 'text/plain' });
    const newerFile = new File(['newer'], 'newer.txt', { type: 'text/plain' });
    (
      globalThis as typeof globalThis & {
        __sectionEditorUploaderFiles?: File[];
      }
    ).__sectionEditorUploaderFiles = [olderFile, newerFile];
    mockedUploadSectionFile.mockImplementation(
      ({ file }: { file: File }) =>
        ({ meta: { arg: { file } } }) as unknown as ReturnType<
          typeof uploadDownloadSectionFile
        >,
    );
    let completeOlderUpload: (() => void) | undefined;
    fakeDispatch.mockImplementation((action: FakeDownloadUploadAction) => ({
      unwrap: () => {
        const file = action.meta.arg.file;
        if (file.name === 'older.txt') {
          return new Promise((resolve) => {
            completeOlderUpload = () =>
              resolve({
                file: { id: 'older-confirmed', fileName: 'older.txt' },
              });
          });
        }
        return Promise.reject('Newer upload failed.');
      },
    }));

    render(
      <SectionEditor
        index={0}
        section={uploadSection}
        productType="DOWNLOAD"
        productId="product-download"
        onRemove={removeParentMock}
        onChange={changeParentMock}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('file-uploader'));
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('Newer upload failed');

    await act(async () => {
      completeOlderUpload?.();
    });

    expect(screen.getByRole('alert')).toHaveTextContent('Newer upload failed');
  });

  it('allows re-uploading the same file after it has been removed', async () => {
    const uploadSection: SectionDraft = {
      id: 'section-download',
      title: 'Assets',
      description: '',
      position: 0,
      lessons: [],
      files: [],
    };
    const sameFile = new File(['asset'], 'asset.zip', {
      type: 'application/zip',
      lastModified: 12345,
    });
    const deleteThunk = Symbol('delete-uploaded-file');

    (
      globalThis as typeof globalThis & {
        __sectionEditorUploaderFiles?: File[];
      }
    ).__sectionEditorUploaderFiles = [sameFile];

    mockedUploadSectionFile.mockImplementation(
      ({ file }: { file: File }) =>
        ({
          meta: {
            arg: {
              file,
            },
          },
        }) as any,
    );
    mockedDeleteUploadedFile.mockReturnValue(deleteThunk as any);

    fakeDispatch.mockImplementation((action: any) => ({
      unwrap: () => {
        if (action === deleteThunk) {
          return Promise.resolve({});
        }

        const uploadedFile = action?.meta?.arg?.file;
        if (uploadedFile) {
          return Promise.resolve({
            file: {
              id: 'file-1',
              fileName: uploadedFile.name,
              fileType: uploadedFile.type,
            },
          });
        }

        return Promise.resolve({});
      },
    }));

    const { rerender } = render(
      <SectionEditor
        index={0}
        section={uploadSection}
        productType="DOWNLOAD"
        showRemoveButton={true}
        productId="product-download"
        onRemove={removeParentMock}
        onChange={changeParentMock}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('file-uploader'));
      await Promise.resolve();
    });

    expect(mockedUploadSectionFile).toHaveBeenCalledTimes(1);

    const uploadedSection =
      changeParentMock.mock.calls[changeParentMock.mock.calls.length - 1]?.[1];

    rerender(
      <SectionEditor
        index={0}
        section={uploadedSection}
        productType="DOWNLOAD"
        showRemoveButton={true}
        productId="product-download"
        onRemove={removeParentMock}
        onChange={changeParentMock}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^remove$/i }));
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^remove$/i }));
      await Promise.resolve();
    });

    expect(mockedDeleteUploadedFile).toHaveBeenCalledWith({
      productId: 'product-download',
      sectionId: 'section-download',
      fileId: 'file-1',
    });

    const sectionAfterRemoval =
      changeParentMock.mock.calls[changeParentMock.mock.calls.length - 1]?.[1];

    rerender(
      <SectionEditor
        index={0}
        section={sectionAfterRemoval}
        productType="DOWNLOAD"
        showRemoveButton={true}
        productId="product-download"
        onRemove={removeParentMock}
        onChange={changeParentMock}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('file-uploader'));
      await Promise.resolve();
    });

    expect(mockedUploadSectionFile).toHaveBeenCalledTimes(2);
  });
});
