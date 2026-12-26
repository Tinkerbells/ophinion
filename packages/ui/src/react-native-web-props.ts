import 'react-native';

// React Native Web accepts `dataSet` on host views and maps it to data-* DOM attributes.
declare module 'react-native' {
  interface ViewProps {
    dataSet?: Record<string, string>;
  }
  interface TextProps {
    dataSet?: Record<string, string>;
  }
}

export {};
