import { useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";

export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);

  const response = await admin.graphql(`
    #graphql
    query {
      products(first: 20) {
        nodes {
          id
          title
          status
          variants(first: 1) {
            nodes { price }
          }
        }
      }
    }
  `);

  const data = await response.json();
  return { products: data.data.products.nodes };
};

export default function ProductsTest() {
  const { products } = useLoaderData();
  return (
    <div style={{ padding: 20 }}>
      <h2>Products in this store</h2>
      <ul>
        {products.map((p) => (
          <li key={p.id}>
            {p.title} ({p.status}) - {p.variants.nodes[0]?.price}
          </li>
        ))}
      </ul>
    </div>
  );
}