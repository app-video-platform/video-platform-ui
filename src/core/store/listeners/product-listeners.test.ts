import { configureStore, createListenerMiddleware } from '@reduxjs/toolkit';

import notificationsReducer from '../notifications/notifications.slice';
import { setupProductListeners } from './product-listeners';
import {
  addImageToProduct,
  createCourseLesson,
  createProduct,
  createProductSection,
  updateCourseLesson,
  updateProductDetails,
  updateProductSection,
} from '../product-store';

describe('product listeners', () => {
  const makeStore = () => {
    const listenerMiddleware = createListenerMiddleware();
    setupProductListeners(listenerMiddleware);

    return configureStore({
      reducer: {
        notifications: notificationsReducer,
      },
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware().prepend(listenerMiddleware.middleware),
    });
  };

  it('dispatches success notifications for create and update product flows', async () => {
    const store = makeStore();

    store.dispatch(
      createProduct.fulfilled(
        {
          id: 'product-1',
          name: 'Masterclass',
          type: 'COURSE',
        } as any,
        'req-1',
        {} as any,
      ),
    );
    store.dispatch(
      updateProductDetails.fulfilled(
        {
          id: 'product-1',
          name: 'Masterclass',
          type: 'COURSE',
        } as any,
        'req-2',
        {} as any,
      ),
    );
    store.dispatch(
      addImageToProduct.fulfilled(
        { productId: 'product-1', imageUrl: 'https://cdn.example.com/image.jpg' },
        'req-3',
        {} as any,
      ),
    );

    await Promise.resolve();

    expect(store.getState().notifications.notifications).toEqual([
      expect.objectContaining({
        title: 'Product Created',
        message: 'Your product Masterclass has been created successfully!',
        type: 'SUCCESS',
      }),
      expect.objectContaining({
        title: 'Product Updated',
        message: 'Product Masterclass updated successfully!',
        type: 'SUCCESS',
      }),
      expect.objectContaining({
        title: 'Image Upload',
        message: 'Product image updated successfully!',
        type: 'SUCCESS',
      }),
    ]);
  });

  it('starts a fresh session with no notifications and marks each new success as unread', async () => {
    const store = makeStore();
    store.dispatch(addImageToProduct.fulfilled(
      { productId: 'product-1', imageUrl: 'https://cdn.example.test/image.jpg' },
      'success', { productId: 'product-1', image: new File(['fixture'], 'image.jpg') },
    ));
    await Promise.resolve();
    expect(store.getState().notifications.notifications).toEqual([
      expect.objectContaining({ title: 'Image Upload', type: 'SUCCESS', isRead: false }),
    ]);
    expect(makeStore().getState().notifications.notifications).toEqual([]);
  });

  it.each([
    ['create Product', createProduct.rejected.type],
    ['update Product', updateProductDetails.rejected.type],
    ['upload image', addImageToProduct.rejected.type],
    ['create section', createProductSection.rejected.type],
    ['update section', updateProductSection.rejected.type],
    ['create lesson', createCourseLesson.rejected.type],
    ['update lesson', updateCourseLesson.rejected.type],
  ])('keeps the prior notification when %s fails', async (_action, type) => {
    const store = makeStore();
    store.dispatch(addImageToProduct.fulfilled(
      { productId: 'product-1', imageUrl: 'https://cdn.example.test/image.jpg' },
      'prior-success', { productId: 'product-1', image: new File(['fixture'], 'image.jpg') },
    ));
    await Promise.resolve();
    const prior = store.getState().notifications.notifications;
    expect(prior).toHaveLength(1);
    store.dispatch({ type, error: { message: 'Synthetic rejection' }, meta: { requestStatus: 'rejected' } });
    await Promise.resolve();
    expect(store.getState().notifications.notifications).toEqual(prior);
  });

  it('dispatches section notifications with the section title in both messages', async () => {
    const store = makeStore();

    store.dispatch(
      createProductSection.fulfilled(
        {
          id: 'section-1',
          title: 'Chapter 1',
          position: 1,
        } as any,
        'req-4',
        {} as any,
      ),
    );
    store.dispatch(
      updateProductSection.fulfilled(
        {
          id: 'section-1',
          title: 'Chapter 1 Revised',
          position: 1,
        } as any,
        'req-5',
        {} as any,
      ),
    );

    await Promise.resolve();

    expect(store.getState().notifications.notifications).toEqual([
      expect.objectContaining({
        title: 'Section Created',
        message: 'Section Chapter 1 created successfully!',
      }),
      expect.objectContaining({
        title: 'Section Updated',
        message: 'Section Chapter 1 Revised updated successfully!',
      }),
    ]);
  });

  it('dispatches lesson notifications with the lesson title in both messages', async () => {
    const store = makeStore();

    store.dispatch(
      createCourseLesson.fulfilled(
        {
          id: 'lesson-1',
          title: 'Lesson A',
          description: '',
          sectionId: 'section-1',
          type: 'VIDEO',
        } as any,
        'req-6',
        {} as any,
      ),
    );
    store.dispatch(
      updateCourseLesson.fulfilled(
        {
          id: 'lesson-1',
          title: 'Lesson A Updated',
          description: '',
          sectionId: 'section-1',
          type: 'VIDEO',
        } as any,
        'req-7',
        {} as any,
      ),
    );

    await Promise.resolve();

    expect(store.getState().notifications.notifications).toEqual([
      expect.objectContaining({
        title: 'Lesson Created',
        message: 'Lesson Lesson A created successfully!',
      }),
      expect.objectContaining({
        title: 'Lesson Updated',
        message: 'Lesson Lesson A Updated updated successfully!',
      }),
    ]);
  });
});
