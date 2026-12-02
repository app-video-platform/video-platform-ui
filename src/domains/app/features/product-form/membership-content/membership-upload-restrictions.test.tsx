import React, { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import MembershipVideoEditor from './membership-video-editor.component';
import MembershipResourceEditor from './membership-resource-editor.component';
import { createBlankMembershipResourceDraft, createBlankMembershipVideoDraft } from './models';

// Exercise the application's real editor, uploader and Uppy restriction engine.
// Large sizes are controlled File metadata, never a large byte-transfer claim.
const limit = 500 * 1024 * 1024;
const originalResizeObserver = global.ResizeObserver;

beforeAll(() => {
  global.ResizeObserver = class {
    observe = jest.fn();
    unobserve = jest.fn();
    disconnect = jest.fn();
  };
});

afterAll(() => {
  global.ResizeObserver = originalResizeObserver;
});

for (const kind of ['VIDEO', 'RESOURCE'] as const) {
  for (const size of [limit, limit + 1]) {
    it(`${kind} real uploader ${size === limit ? 'accepts the maximum' : 'rejects above maximum'} metadata size`, async () => {
      const saved = jest.fn();
      const cancel = jest.fn();
      function Editor() {
        const [video, setVideo] = useState({ ...createBlankMembershipVideoDraft(), title: 'Synthetic Video' });
        const [resource, setResource] = useState({ ...createBlankMembershipResourceDraft(), title: 'Synthetic Resource' });
        return kind === 'VIDEO'
          ? <MembershipVideoEditor value={video} onChange={setVideo} onSave={() => saved(video.video)} onCancel={cancel} />
          : <MembershipResourceEditor value={resource} onChange={setResource} onSave={() => saved(resource.file)} onCancel={cancel} />;
      }
      const { container } = render(<Editor />);
      await waitFor(() => expect(container.querySelector('input[type="file"]')).not.toBeNull());
      const file = new File(['synthetic metadata boundary'], kind === 'VIDEO' ? 'synthetic.mp4' : 'synthetic.pdf', {
        type: kind === 'VIDEO' ? 'video/mp4' : 'application/pdf',
      });
      Object.defineProperty(file, 'size', { value: size });
      fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });
      if (size === limit) {
        await screen.findByText(/Selected file: synthetic/);
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        expect(saved).toHaveBeenCalledWith(expect.objectContaining({ size, fileName: file.name, fileType: file.type }));
      } else {
        await screen.findByText(/exceeds maximum allowed size/i);
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        expect(saved).not.toHaveBeenCalled();
        expect(screen.queryByText(/Selected file: synthetic/)).not.toBeInTheDocument();
      }
    });
  }
}
