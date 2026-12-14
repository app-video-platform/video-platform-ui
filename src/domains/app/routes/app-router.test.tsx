/// <reference types="@testing-library/jest-dom" />

import React from 'react';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useSelector } from 'react-redux';

import AppRouter from './app-router';
import { UserRole } from '@core/api';

jest.mock('react-redux', () => ({
  useSelector: jest.fn(),
  useDispatch: () => jest.fn(),
}));

jest.mock('../pages', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  const { Outlet } =
    jest.requireActual<typeof import('react-router-dom')>('react-router-dom');

  const makePage = (name: string) => {
    const MockPage = () => ReactActual.createElement('div', null, name);
    MockPage.displayName = `Mock${name.replace(/\s+/g, '')}`;
    return MockPage;
  };

  const MockOutletPage = () => ReactActual.createElement(Outlet);
  MockOutletPage.displayName = 'MockOutletPage';

  return {
    AllProductsTab: makePage('All products'),
    AdminAuditPage: makePage('Admin audit'),
    AdminPage: makePage('Admin dashboard'),
    AdminProductsPage: makePage('Admin products'),
    AdminUsersPage: makePage('Admin users'),
    AppLayout: MockOutletPage,
    Cart: makePage('Cart'),
    ConsultationTab: makePage('Consultations'),
    CoursesTab: makePage('Courses'),
    CreatorAnalytics: makePage('Analytics'),
    CreatorDashboard: makePage('Creator dashboard'),
    CustomerDetail: makePage('Customer detail'),
    CustomersList: makePage('Customers list'),
    DownloadPackagesTab: makePage('Downloads'),
    ExplorePage: makePage('Explore'),
    GalacticaHome: makePage('User home'),
    LibraryPage: MockOutletPage,
    Onboarding: makePage('Onboarding'),
    ProductForm: makePage('Product form'),
    ProductLandingPageBuilder: makePage('Product landing page builder'),
    ProductOverview: makePage('Product overview'),
    ProductPage: makePage('Product page'),
    ProductPreview: makePage('Product preview'),
    ProductsList: makePage('Products list'),
    SalesPage: makePage('Sales'),
    SearchResultsPage: makePage('Search results'),
    SettingsPage: makePage('Settings'),
    StorefrontPage: makePage('Storefront'),
    CreatorStorefrontPage: makePage('Creator Storefront'),
    WishlistTab: makePage('Wishlist'),
  };
});

const renderRouter = (roles: UserRole[] | null, initialEntry = '/') => {
  const state = {
    auth: {
      user: roles ? {
        firstName: 'Test',
        lastName: 'User',
        email: 'test@example.test',
        roles,
      } : null,
      loading: false,
      error: null,
      isUserLoggedIn: true,
    },
  };
  (useSelector as unknown as jest.Mock).mockImplementation((selector) =>
    selector(state),
  );

  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <AppRouter />
    </MemoryRouter>,
  );
};

describe('AppRouter role routing', () => {
  it('resolves / to the admin dashboard for admins', () => {
    renderRouter([UserRole.ADMIN]);

    expect(screen.getByText('Admin dashboard')).toBeInTheDocument();
  });

  it('resolves / to the creator dashboard for creators', () => {
    renderRouter([UserRole.CREATOR]);

    expect(screen.getByText('Creator dashboard')).toBeInTheDocument();
  });

  it('resolves / to normal home for users', () => {
    renderRouter([UserRole.USER]);

    expect(screen.getByText('User home')).toBeInTheDocument();
  });

  it.each([UserRole.CREATOR, UserRole.USER, UserRole.ADMIN])(
    'preserves the app-prefixed onboarding entry for %s',
    (role) => {
      renderRouter([role], '/app/onboarding');
      expect(screen.getByText('Onboarding')).toBeInTheDocument();
    },
  );

  it('renders admin user management for admins', () => {
    renderRouter([UserRole.ADMIN], '/admin/users');

    expect(screen.getByText('Admin users')).toBeInTheDocument();
  });

  it.each([UserRole.USER, UserRole.CREATOR, UserRole.ADMIN])(
    'allows %s to reach the shared server-backed Library route',
    (role) => {
      renderRouter([role], '/library/my-courses');
      expect(screen.getByText('Courses')).toBeInTheDocument();
    },
  );

  it('renders creator customer routes for creators', () => {
    renderRouter([UserRole.CREATOR], '/customers');

    expect(screen.getByText('Customers list')).toBeInTheDocument();

    renderRouter([UserRole.CREATOR], '/customers/cust-1');

    expect(screen.getByText('Customer detail')).toBeInTheDocument();
  });

  it.each([
    ['/customers', 'Customers list'],
    ['/customers/cust-1', 'Customer detail'],
    ['/sales', 'Sales'],
    ['/analytics', 'Analytics'],
    ['/storefront', 'Creator Storefront'],
  ])('does not render Creator-only %s route for admins', (path, pageText) => {
    renderRouter([UserRole.ADMIN], path);

    expect(screen.queryByText(pageText)).toBeNull();
  });

  it('renders the Product Overview route without colliding with Product Workspace routes', () => {
    renderRouter([UserRole.CREATOR], '/products/product-1');

    expect(screen.getByText('Product overview')).toBeInTheDocument();

    renderRouter([UserRole.CREATOR], '/products/product-1/landing-page');

    expect(screen.getByText('Product landing page builder')).toBeInTheDocument();

    renderRouter([UserRole.CREATOR], '/products/product-1/preview');

    expect(screen.getByText('Product preview')).toBeInTheDocument();

    renderRouter([UserRole.CREATOR], '/products/edit/product-1');

    expect(screen.getByText('Product form')).toBeInTheDocument();
  });

  it('renders the Creator Storefront route and redirects the legacy preview route', () => {
    renderRouter([UserRole.CREATOR], '/storefront');

    expect(screen.getByText('Creator Storefront')).toBeInTheDocument();

    renderRouter([UserRole.CREATOR], '/my-page-preview');

    expect(screen.getByText('Creator Storefront')).toBeInTheDocument();
  });

  it.each([null, [UserRole.USER], [UserRole.CREATOR], [UserRole.ADMIN]])(
    'keeps the public Storefront route available to %s',
    (roles) => {
      renderRouter(roles, '/store/creator-1');
      expect(screen.getByText('Storefront')).toBeInTheDocument();
    },
  );
});

const productManagementRoutes = [
  ['/products', 'Products list'],
  ['/products/create', 'Product form'],
  ['/products/edit/product-1', 'Product form'],
  ['/products/edit/COURSE/product-1', 'Product form'],
  ['/products/product-1', 'Product overview'],
  ['/products/product-1/landing-page', 'Product landing page builder'],
  ['/products/product-1/preview', 'Product preview'],
];
const roleManagementRoutes = [
  ...[...productManagementRoutes, ['/customers', 'Customers list'], ['/customers/cust-1', 'Customer detail'],
    ['/sales', 'Sales'], ['/analytics', 'Analytics'], ['/storefront', 'Creator Storefront']]
    .map(([path, page]) => ['NAV-004', UserRole.CREATOR, path, page]),
  ...[...productManagementRoutes, ['/admin', 'Admin dashboard'], ['/admin/users', 'Admin users'],
    ['/admin/products', 'Admin products'], ['/admin/products/create', 'Product form'], ['/admin/audit', 'Admin audit']]
    .map(([path, page]) => ['NAV-005', UserRole.ADMIN, path, page]),
];

describe('Management route authorization contracts', () => {
  it.each(roleManagementRoutes)('%s %s resolves permitted %s to %s', (_case, role, path, page) => {
    // Real AppRouter and ProtectedRoute; pages are controlled so ownership/data
    // failures cannot masquerade as a routing or role-guard result.
    renderRouter([role as UserRole], path);
    expect(screen.getByText(page)).toBeInTheDocument();
  });
});
