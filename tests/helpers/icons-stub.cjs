// Stands in for lucide-react-native, whose icons need React Native
module.exports = new Proxy({}, { get: (_, name) => (name === '__esModule' ? true : name) });
